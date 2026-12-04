import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectWatchEvents, readWatchSnapshot, resolveNotifyMode, type WatchEvent, type WatchSnapshot } from '../src/watch.ts';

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
    CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, state TEXT NOT NULL, wave INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, title TEXT NOT NULL, decision TEXT);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  return db;
}

/** A campaign of two waves plus a failed ticket left by the previous campaign, bound through `campaign_plan`. */
function campaignDb(): { dir: string; dbPath: string } {
  const { dir, dbPath } = gitDb(), db = new DatabaseSync(dbPath);
  for (const [id, wave, state] of [['W1-A', 1, 'running'], ['W1-B', 1, 'running'], ['W2-A', 2, 'queued'], ['OLD-FAIL', 1, 'failed']] as const) {
    db.prepare('INSERT INTO tickets(id, state, wave) VALUES (?, ?, ?)').run(id, state, wave);
  }
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('campaign_plan', JSON.stringify({ goal: 'ship', ticket_ids: ['W1-A', 'W1-B', 'W2-A'] }));
  db.close();
  return { dir, dbPath };
}

test('v0.2.14 the campaign plan scopes the watcher: wave 1 finishing wakes while wave 2 is queued, an old failed ticket never blocks the final state', () => {
  const { dir, dbPath } = campaignDb();
  try {
    const milestone = { alertStates: new Set(['failed']), finalStates: true };
    let base = mustSnap(dbPath);
    assert.equal(base.scoped, true);
    assert.deepEqual([...base.tickets], [['W1-A', 'running'], ['W1-B', 'running'], ['W2-A', 'queued']]);
    assert.equal(base.failed, 0, 'the previous campaign\'s failed ticket is not this campaign\'s failure');
    assert.deepEqual(detectWatchEvents(base, base, milestone), []);

    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE tickets SET state=? WHERE id=?').run('merged', 'W1-A');
    db.close();
    let cur = mustSnap(dbPath);
    assert.deepEqual(detectWatchEvents(base, cur, milestone), [], 'one of two merges is not a wave');
    base = cur;

    const db2 = new DatabaseSync(dbPath);
    db2.prepare('UPDATE tickets SET state=? WHERE id=?').run('stopped', 'W1-B');
    db2.close();
    cur = mustSnap(dbPath);
    assert.deepEqual(detectWatchEvents(base, cur, milestone), [{ type: 'wave_done', wave: 1, total: 2 }]);
    base = cur;

    const db3 = new DatabaseSync(dbPath);
    db3.prepare('UPDATE tickets SET state=? WHERE id=?').run('merged', 'W2-A');
    db3.close();
    cur = mustSnap(dbPath);
    assert.deepEqual(detectWatchEvents(base, cur, milestone), [{ type: 'all_idle', flying: 0 }, { type: 'wave_done', wave: 2, total: 1 }, { type: 'campaign_done', total: 3 }]);
    assert.deepEqual(detectWatchEvents(base, cur).map((e) => e.type), ['state_change', 'all_idle'], 'verbose keeps its legacy stream: no wave events');

    // Without a plan the whole library counts again, so the old failed ticket does hold the final state back.
    const db4 = new DatabaseSync(dbPath);
    db4.prepare('DELETE FROM meta WHERE key=?').run('campaign_plan');
    db4.close();
    const all = mustSnap(dbPath);
    assert.equal(all.scoped, false);
    assert.deepEqual([all.done, all.total, all.failed], [3, 4, 1]);
    assert.deepEqual(detectWatchEvents(base, all, milestone).filter((e) => e.type === 'campaign_done'), []);
  } finally {
    rm(dir);
  }
});

test('v0.2.14 a later wave landing while the lowest wave is still open is no milestone and never ends the watch', () => {
  const { dir, dbPath } = campaignDb();
  try {
    const milestone = { alertStates: new Set(['failed']), finalStates: true };
    const base = mustSnap(dbPath);
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE tickets SET state=? WHERE id=?').run('stopped', 'W2-A');
    db.close();
    const cur = mustSnap(dbPath);
    assert.deepEqual(detectWatchEvents(base, cur, milestone), [], 'wave 1 is the lowest open wave: stopping every wave 2 ticket is not a cleared wave');
    assert.deepEqual(detectWatchEvents(base, cur), [], 'the early stop is not a wake in the legacy stream either');
    assert.equal(cur.done < cur.total, true);

    // Wave 1 finishing afterwards is still the milestone, even though wave 2 was already final in the baseline.
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('UPDATE tickets SET state=? WHERE id IN (?, ?)').run('merged', 'W1-A', 'W1-B');
    db2.close();
    const last = mustSnap(dbPath);
    assert.deepEqual(detectWatchEvents(cur, last, milestone), [{ type: 'all_idle', flying: 0 }, { type: 'wave_done', wave: 1, total: 2 }, { type: 'campaign_done', total: 3 }]);
  } finally {
    rm(dir);
  }
});

test('v0.2.14 a plan that names no known ticket, or a missing wave column, never scopes or breaks the snapshot', () => {
  const { dir, dbPath } = gitDb(), db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE tickets DROP COLUMN wave');
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T1', 'running');
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('campaign_plan', JSON.stringify({ goal: 'ship', ticket_ids: ['GONE-1'] }));
  db.close();
  try {
    const snap = mustSnap(dbPath);
    assert.deepEqual([snap.scoped, snap.total, snap.waveOf.get('T1')], [false, 1, 1]);
    assert.deepEqual(detectWatchEvents(snap, snap, { finalStates: true }), []);
  } finally {
    rm(dir);
  }
});

test('v0.2.15 the campaigns table scopes the watcher read-only and isolates waves per campaign', () => {
  const { dir, dbPath } = gitDb(), db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE campaigns (id TEXT PRIMARY KEY, status TEXT NOT NULL, plan_json TEXT NOT NULL, doc_path TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    ALTER TABLE tickets ADD COLUMN campaign_id TEXT;`);
  const ins = db.prepare('INSERT INTO tickets(id, state, wave, campaign_id) VALUES (?, ?, ?, ?)');
  for (const [id, state, cid] of [['A-1', 'merged', 'camp-a'], ['A-2', 'merged', 'camp-a'], ['B-1', 'running', 'camp-b'], ['B-2', 'running', 'camp-b'], ['OLD', 'failed', null]] as const) ins.run(id, state, 1, cid);
  const camp = db.prepare('INSERT INTO campaigns(id, status, plan_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  camp.run('camp-a', 'active', JSON.stringify({ goal: 'A', ticket_ids: ['A-1', 'A-2'] }), '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
  camp.run('camp-b', 'active', JSON.stringify({ goal: 'B', ticket_ids: ['B-1', 'B-2'] }), '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z');
  db.close();
  try {
    const milestone = { alertStates: new Set(['failed']), finalStates: true }, base = mustSnap(dbPath);
    assert.equal(base.scoped, true);
    assert.deepEqual([...base.tickets.keys()].sort(), ['A-1', 'A-2', 'B-1', 'B-2'], '未划入任何战役的历史票不进范围');
    // 只读：不建表不迁表，读完库结构原样。
    const after = new DatabaseSync(dbPath, { readOnly: true });
    assert.deepEqual((after.prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name), ['campaigns', 'cards', 'meta', 'tickets']);
    after.close();
    // B 的 W1 收口是 B 自己的里程碑；早已收口的 A 不重复报，也不被 B 冒充。
    const writer = new DatabaseSync(dbPath);
    writer.prepare('UPDATE tickets SET state=? WHERE id IN (?, ?)').run('merged', 'B-1', 'B-2');
    writer.close();
    const cur = mustSnap(dbPath);
    assert.deepEqual(detectWatchEvents(base, cur, milestone), [
      { type: 'all_idle', flying: 0 }, { type: 'wave_done', wave: 1, total: 2, campaign: 'camp-b' }, { type: 'campaign_done', total: 2, campaign: 'camp-b' },
    ]);
    const onlyA = readWatchSnapshot(dbPath, 'camp-a');
    assert.deepEqual([...onlyA!.tickets.keys()].sort(), ['A-1', 'A-2'], '--campaign 只跟那一场');
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'src', 'watch.ts'), 'utf8'), /new HufuStore/, '值守绝不构造会写库迁表的 store');
  } finally {
    rm(dir);
  }
});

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
  // The developer's own ~/.hufu/config.json must not flip the mode under test.
  env.HUFU_USER_CONFIG = path.join(os.tmpdir(), 'hufu-watch-absent-user-config.json');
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

test('verbose: --ignore-existing skips the baseline and a later card wakes the script', { timeout: 20_000 }, async () => {
  const { dir, dbPath } = gitDb();
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-ready', 'ready_to_merge');
  db.prepare('INSERT INTO cards(id, ticket_id, title, decision) VALUES (?, ?, ?, NULL)').run('C-old', 'T-ready', 'already open');
  db.close();
  // 0.2.14 defaults to milestone; the ready_to_merge baseline wake is the explicit verbose contract.
  const immediate = startWatch(scriptEntry, ['--cwd', dir, '--notify-mode', 'verbose', '--interval', '1000', '--timeout', '30'], childEnv());
  try {
    const now = await waitDone(immediate.child, immediate.done, 10000);
    assert.equal(now.code, 0, `${now.stderr}\n${now.stdout}`);
    assert.match(now.stdout, /\[hufu-watch\] IMMEDIATE cards=1 ready=1/);
    const body = jsonLine(now.stdout);
    assert.equal(body.event, 'existing');
    assert.deepEqual(body.cards, ['C-old']);
    assert.deepEqual(body.ready_to_merge, ['T-ready']);

    const jsonChild = startWatch(hooksEntry, ['watch', '--cwd', dir, '--notify-mode', 'verbose', '--json', '--interval', '1000', '--timeout', '30'], childEnv());
    try {
      const jsonRun = await waitDone(jsonChild.child, jsonChild.done, 10000);
      assert.equal(jsonRun.code, 0, `${jsonRun.stderr}\n${jsonRun.stdout}`);
      assert.doesNotMatch(jsonRun.stdout, /\[hufu-watch\]/);
      assert.equal(jsonLine(jsonRun.stdout).event, 'existing');
    } finally {
      if (jsonChild.child.exitCode === null) jsonChild.child.kill();
    }

    const readyFile = path.join(dir, 'ready');
    const held = startWatch(scriptEntry, ['--cwd', dir, '--notify-mode', 'verbose', '--ignore-existing', '--interval', '1000', '--timeout', '30'], childEnv(readyFile));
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

test('verbose: runWatch child exits on state_change and prints the wake summary with the raw JSON line', { timeout: 20_000 }, async () => {
  const { dir, dbPath } = gitDb();
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-1', 'running');
  db.close();
  const readyFile = path.join(dir, 'ready');
  const { child, done } = startWatch(hooksEntry, ['watch', '--cwd', dir, '--notify-mode', 'verbose', '--interval', '1000', '--timeout', '30'], childEnv(readyFile));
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

/** The three milestone lines and nothing else: no raw JSON blob is appended in human mode. */
function milestoneLines(stdout: string): string[] {
  const lines = stdout.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 3, `expected a 3-line milestone summary, got:\n${stdout}`);
  assert.doesNotMatch(stdout, /^\s*\{/m, 'human mode must not append raw JSON');
  assert.match(lines[0] ?? '', /^【虎符 · 里程碑唤醒】\[hufu-watch\] MILESTONE /);
  assert.match(lines[2] ?? '', /^下一步：调用 hufu_board_summary\(\{ compact: true \}\) 查看详情$/);
  return lines;
}
/** State change written while the watcher polls: the busy timeout absorbs a concurrent read. */
const setTicket = (dbPath: string, id: string, state: string): void => {
  const db = new DatabaseSync(dbPath, { timeout: 3000 });
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state').run(id, state);
  db.close();
};

test('milestone (default): quiet polls advance the baseline and a failure wakes with a 3-line summary', { timeout: 40_000 }, async () => {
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
    setTicket(dbPath, 'T-loop', 'failed');
    const result = await waitDone(child, done, 8000);
    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
    assert.doesNotMatch(result.stdout, /TIMEOUT/);
    const lines = milestoneLines(result.stdout);
    assert.match(lines[0]!, /MILESTONE state_change:T-loop all_idle$/);
    assert.equal(lines[1], '待拍板 0 · 在飞 0 · 失败 1 · 已合 0/1');
  } finally {
    if (child.exitCode === null) child.kill();
    rm(dir);
  }
});

test('milestone (default): a single ticket merging stays quiet, the last one wakes as wave cleared + campaign done', { timeout: 40_000 }, async () => {
  const { dir, dbPath } = gitDb();
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-a', 'running');
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-b', 'running');
  db.close();
  const readyFile = path.join(dir, 'ready');
  const { child, done } = startWatch(hooksEntry, ['watch', '--cwd', dir, '--interval', '1000', '--timeout', '30'], childEnv(readyFile));
  try {
    await waitForReady(readyFile, child);
    await holdQuiet(child, done, dbPath, 'T-a', 'ready_to_merge');
    await holdQuiet(child, done, dbPath, 'T-a', 'merged');
    setTicket(dbPath, 'T-b', 'merged');
    const result = await waitDone(child, done, 8000);
    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
    const lines = milestoneLines(result.stdout);
    assert.equal(lines[0], '【虎符 · 里程碑唤醒】[hufu-watch] MILESTONE all_idle wave_done:W1 campaign_done:2');
    assert.equal(lines[1], '待拍板 0 · 在飞 0 · 失败 0 · 已合 2/2');
  } finally {
    if (child.exitCode === null) child.kill();
    rm(dir);
  }
});

test('milestone (default): wave 1 finishing wakes while wave 2 is still queued and the old failed ticket stays out of the count', { timeout: 40_000 }, async () => {
  const { dir, dbPath } = campaignDb();
  const readyFile = path.join(dir, 'ready');
  const { child, done } = startWatch(hooksEntry, ['watch', '--cwd', dir, '--interval', '1000', '--timeout', '30'], childEnv(readyFile));
  try {
    await waitForReady(readyFile, child);
    await holdQuiet(child, done, dbPath, 'W1-A', 'merged');
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE tickets SET state=? WHERE id=?').run('merged', 'W1-B');
    db.close();
    const result = await waitDone(child, done, 8000);
    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
    assert.doesNotMatch(result.stdout, /TIMEOUT/);
    const lines = milestoneLines(result.stdout);
    assert.equal(lines[0], '【虎符 · 里程碑唤醒】[hufu-watch] MILESTONE wave_done:W1');
    assert.equal(lines[1], '待拍板 0 · 在飞 1 · 失败 0 · 已合 2/3');
  } finally {
    if (child.exitCode === null) child.kill();
    rm(dir);
  }
});

test('milestone + --json is the complete machine feed: routine merges still wake with the legacy payload', { timeout: 30_000 }, async () => {
  const { dir, dbPath } = gitDb();
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-wait', 'ready_to_merge');
  db.close();
  // A ticket that already waits for its merge is reported at startup (legacy `existing` shape, no human line).
  const immediate = startWatch(hooksEntry, ['watch', '--cwd', dir, '--json', '--interval', '1000', '--timeout', '30'], childEnv());
  const readyFile = path.join(dir, 'ready');
  const held = startWatch(hooksEntry, ['watch', '--cwd', dir, '--json', '--ignore-existing', '--interval', '1000', '--timeout', '30'], childEnv(readyFile));
  try {
    const now = await waitDone(immediate.child, immediate.done, 10000);
    assert.equal(now.code, 0, `${now.stderr}\n${now.stdout}`);
    assert.equal(now.stdout.trimEnd().split(/\r?\n/).length, 1, '--json prints exactly one machine line');
    assert.doesNotMatch(now.stdout, /【虎符|hufu-watch】/);
    const existing = JSON.parse(now.stdout.trim()) as { event: string; cards: string[]; ready_to_merge: string[] };
    assert.equal(existing.event, 'existing');
    assert.deepEqual(existing.cards, []);
    assert.deepEqual(existing.ready_to_merge, ['T-wait']);
    // ...and a later single-ticket merge still wakes the feed, which never hides a transition from a program.
    await waitForReady(readyFile, held.child);
    setTicket(dbPath, 'T-wait', 'merged');
    const woke = await waitDone(held.child, held.done, 8000);
    assert.equal(woke.code, 0, `${woke.stderr}\n${woke.stdout}`);
    const body = JSON.parse(woke.stdout.trim()) as { event: string; events: Array<{ type: string; id: string; to: string }> };
    assert.equal(body.event, 'transition');
    assert.ok(body.events?.some((event) => event.type === 'state_change' && event.id === 'T-wait' && event.to === 'merged'));
  } finally {
    if (immediate.child.exitCode === null) immediate.child.kill();
    if (held.child.exitCode === null) held.child.kill();
    rm(dir);
  }
});

test('milestone (default): an open card wakes at once and a pending merge alone does not', { timeout: 30_000 }, async () => {
  const { dir, dbPath } = gitDb();
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-ready', 'ready_to_merge');
  db.close();
  // ready_to_merge is progress, not a milestone: the watcher arms and keeps waiting.
  const armed = startWatch(scriptEntry, ['--cwd', dir, '--interval', '1000', '--timeout', '30'], childEnv(path.join(dir, 'ready')));
  try {
    await waitForReady(path.join(dir, 'ready'), armed.child);
    assert.equal(armed.child.exitCode, null, armed.child.exitCode === null ? '' : (await armed.done).stdout);
    const cardDb = new DatabaseSync(dbPath);
    cardDb.prepare('INSERT INTO cards(id, ticket_id, title, decision) VALUES (?, ?, ?, NULL)').run('C-old', 'T-ready', 'already open');
    cardDb.close();
    const woke = await waitDone(armed.child, armed.done, 8000);
    assert.equal(woke.code, 0, `${woke.stderr}\n${woke.stdout}`);
    const lines = milestoneLines(woke.stdout);
    assert.equal(lines[0], '【虎符 · 里程碑唤醒】[hufu-watch] MILESTONE new_card:C-old');
    assert.equal(lines[1], '待拍板 1 · 在飞 1 · 失败 0 · 已合 0/1');
  } finally {
    if (armed.child.exitCode === null) armed.child.kill();
  }
  try {
    // A restart with that card still open reports it immediately (the machine feed is covered above).
    const immediate = startWatch(scriptEntry, ['--cwd', dir, '--interval', '1000', '--timeout', '30'], childEnv());
    const now = await waitDone(immediate.child, immediate.done, 10000);
    assert.equal(now.code, 0, `${now.stderr}\n${now.stdout}`);
    const lines = milestoneLines(now.stdout);
    assert.equal(lines[0], '【虎符 · 里程碑唤醒】[hufu-watch] MILESTONE existing_cards cards=1');
    assert.equal(lines[1], '待拍板 1 · 在飞 1 · 失败 0 · 已合 0/1');
  } finally {
    rm(dir);
  }
});

test('quiet never wakes (flag or config) and --notify-mode overrides hooks.notify_mode', { timeout: 30_000 }, async () => {
  assert.equal(resolveNotifyMode([], undefined), 'milestone');
  assert.equal(resolveNotifyMode(['--notify-mode', 'quiet'], 'verbose'), 'quiet');
  assert.equal(resolveNotifyMode(['--notify-mode', 'bogus'], 'verbose'), 'verbose');
  assert.equal(resolveNotifyMode(['--cwd', '--notify-mode'], undefined), 'milestone');
  const { dir, dbPath } = gitDb();
  try {
    const db = new DatabaseSync(dbPath);
    db.prepare('INSERT INTO cards(id, ticket_id, title, decision) VALUES (?, ?, ?, NULL)').run('C-1', 'T-1', 'open card');
    db.close();
    // Default milestone would wake at once on the open card; quiet exits without a word.
    const flagged = startWatch(scriptEntry, ['--cwd', dir, '--notify-mode', 'quiet', '--interval', '1000', '--timeout', '30'], childEnv());
    const byFlag = await waitDone(flagged.child, flagged.done, 10000);
    assert.equal(byFlag.code, 0, byFlag.stderr);
    assert.equal(byFlag.stdout, '');
    assert.equal(byFlag.stderr, '');

    const userCfg = path.join(dir, 'user-config.json');
    fs.writeFileSync(userCfg, JSON.stringify({ trusted_workspaces: [dir] }), 'utf8');
    const trustedEnv = { ...childEnv(), HUFU_USER_CONFIG: userCfg };
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.hufu', 'config.json'), JSON.stringify({ hooks: { notify_mode: 'quiet' } }), 'utf8');
    const byConfig = startWatch(scriptEntry, ['--cwd', dir, '--interval', '1000', '--timeout', '30'], trustedEnv);
    const configured = await waitDone(byConfig.child, byConfig.done, 10000);
    assert.equal(configured.code, 0, configured.stderr);
    assert.equal(configured.stdout, '');

    // The flag wins over the config: verbose still wakes on the open card with the legacy line.
    const overridden = startWatch(scriptEntry, ['--cwd', dir, '--notify-mode', 'verbose', '--interval', '1000', '--timeout', '30'], trustedEnv);
    const verbose = await waitDone(overridden.child, overridden.done, 10000);
    assert.equal(verbose.code, 0, `${verbose.stderr}\n${verbose.stdout}`);
    assert.match(verbose.stdout, /\[hufu-watch\] IMMEDIATE cards=1 ready=0/);
  } finally {
    rm(dir);
  }
});

test('verbose: quiet polls advance the baseline so idle → flying → stopped reports all_idle', { timeout: 40_000 }, async () => {
  const { dir, dbPath } = gitDb();
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-idle', 'stopped');
  db.close();
  const readyFile = path.join(dir, 'ready');
  const { child, done } = startWatch(hooksEntry, ['watch', '--cwd', dir, '--notify-mode', 'verbose', '--interval', '1000', '--timeout', '30'], childEnv(readyFile));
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
