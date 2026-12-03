import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HufuEngine } from '../src/engine.ts';
import { openCtx } from '../src/mcp-snapshot.ts';
import { runSubmitTicket, runSubmitWave } from '../src/mcp-submit.ts';
import { applySlot, slotPortReq } from '../src/slots.ts';
import { HufuStore } from '../src/store.ts';
import type { DispatchRequest, TicketRecord } from '../src/types.ts';
import { resolveWinShim } from '../src/win-shim.ts';

const BASE = 'a'.repeat(40);
// safe-refactor-guard 端口 = port_base 3400 + 任务序号 * stride 5；首票 3400。
const SLOT_PORT = 3400;
const LOCAL_RUNNER = path.join(process.cwd(), 'src', 'local-runner.ts');
const LOC_SCRIPT = path.join(process.cwd(), 'scripts', 'loc.ts');

// 真实样本：npm 11.16.0 生成的 node_modules/.bin/esbuild.cmd（入口无脚本扩展名，变量走 SET "VAR=%dp0%\..."）。
const NPM11_ESBUILD_CMD = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\..\\esbuild\\bin\\esbuild" %*',
  '',
].join('\r\n');
// 真实样本：旧式单行 shim（tests/local-runner.test.ts 自 v0.1 起回放）。
const LEGACY_ONE_LINE_CMD = '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\demo-cli\\cli.mjs" %*\r\n';

function tmp(t: TestContext, prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ticket(overrides: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 'T-1', title: '插槽票据', state: 'queued', revision: 1, host: 'local', worktree: '/test/worktree',
    branch: 'test/slot', target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: null,
    author_family: 'coder', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: '2026-12-03T00:00:00.000Z', ...overrides,
  };
}

function workspace(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ws-')));
  const dbPath = path.join(dir, 'hufu.sqlite');
  const env = { HUFU_DB_PATH: dbPath, HUFU_USER_CONFIG: path.join(dir, 'user.json') };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const c = openCtx(dir, 'test');
  // 清理钩子按注册顺序执行：先关库再删目录，否则 Windows 上目录句柄未释放会 EPERM。
  t.after(() => {
    c.store.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { c, dir, dbPath };
}

const text = (res: { content: Array<{ text?: string }> }) => res.content[0]!.text ?? '';
const isErr = (res: { isError?: boolean; content: unknown }) => res.isError === true;
function writeBudget(c: ReturnType<typeof openCtx>, maxOpenCards?: number): void {
  fs.mkdirSync(path.dirname(c.cfgPath), { recursive: true });
  fs.writeFileSync(c.cfgPath, JSON.stringify({ schema_version: 1, budgets: maxOpenCards === undefined ? {} : { max_open_cards: maxOpenCards } }));
}

test('resolveWinShim replays the npm 11 SET "VAR=%dp0%\\..." shim and the legacy one-line shim', (t) => {
  const dir = tmp(t, 'hufu-shim-');

  const bin = path.join(dir, 'node_modules', '.bin');
  const entry = path.join(dir, 'node_modules', 'esbuild', 'bin', 'esbuild');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '#!/usr/bin/env node\n');
  const npm11 = path.join(bin, 'esbuild.cmd');
  fs.writeFileSync(npm11, NPM11_ESBUILD_CMD);
  const resolved = resolveWinShim(npm11, ['--version']);
  assert.deepEqual(resolved, { bin: process.execPath, args: [entry, '--version'] }, 'npm 11 shim must map to [node, entry, ...args]');

  const legacyDir = path.join(dir, 'legacy-bin');
  fs.mkdirSync(path.join(legacyDir, 'node_modules', 'demo-cli'), { recursive: true });
  const legacyEntry = path.join(legacyDir, 'node_modules', 'demo-cli', 'cli.mjs');
  fs.writeFileSync(legacyEntry, 'process.stdin.resume();\n');
  const legacy = path.join(legacyDir, 'demo-shim.cmd');
  fs.writeFileSync(legacy, LEGACY_ONE_LINE_CMD);
  assert.deepEqual(resolveWinShim(legacy, ['a', 'b']), { bin: process.execPath, args: [legacyEntry, 'a', 'b'] });

  const direct = path.join(legacyDir, 'direct.cmd');
  fs.writeFileSync(direct, '"%~dp0node_modules\\demo-cli\\cli.mjs" %*\r\n');
  assert.deepEqual(resolveWinShim(direct, []), { bin: process.execPath, args: [legacyEntry] });
  const variable = path.join(legacyDir, 'variable.cmd');
  fs.writeFileSync(variable, 'SET "CLI_DIR=%~dp0\\node_modules\\demo-cli"\r\n"%CLI_DIR%\\cli.mjs" %*\r\n');
  assert.deepEqual(resolveWinShim(variable, ['x']), { bin: process.execPath, args: [legacyEntry, 'x'] });
});

test('resolveWinShim keeps the official npm and npx fallback and executes native entries directly', (t) => {
  const dir = tmp(t, 'hufu-official-shim-');
  const entries = path.join(dir, 'node_modules', 'npm', 'bin');
  const bin = '\\node_modules\\npm\\bin\\';
  fs.mkdirSync(entries, { recursive: true });
  for (const name of ['npm', 'npx']) {
    const entry = path.join(entries, name + '-cli.js'), shim = path.join(dir, name + '.cmd');
    fs.writeFileSync(entry, '');
    fs.writeFileSync(shim, [
      'SET "NODE_EXE=%~dp0\\node.exe"',
      'SET "NPM_PREFIX_JS=%~dp0' + bin + 'npm-prefix.js"',
      'SET "CLI_JS=%~dp0' + bin + name + '-cli.js"',
      'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
      '  SET "PREFIX_CLI_JS=%%F' + bin + name + '-cli.js"',
      ')',
      'IF EXIST "%PREFIX_CLI_JS%" (',
      '  SET "CLI_JS=%PREFIX_CLI_JS%"',
      ')',
      'SET "CLI_JS=%~dp0\\missing.js"',
      '"%NODE_EXE%" "%CLI_JS%" %*',
    ].join('\r\n'));
    assert.deepEqual(resolveWinShim(shim, ['x']), { bin: process.execPath, args: [entry, 'x'] });
  }
  const shim = path.join(dir, 'native.cmd');
  for (const name of ['helper.dll', 'helper.cmd', 'helper.bat']) fs.writeFileSync(path.join(dir, name), '');
  fs.mkdirSync(path.join(dir, 'subdir.exe'));
  for (const name of ['helper.EXE', 'helper.com']) {
    const entry = path.join(dir, name);
    fs.writeFileSync(entry, '');
    fs.writeFileSync(shim, ['helper.dll', 'helper.cmd', 'helper.bat', 'subdir.exe', name].map((p) => '"%~dp0\\' + p + '" %*').join('\r\n'));
    assert.deepEqual(resolveWinShim(shim, ['x']), { bin: entry, args: ['x'] });
  }
});

test('resolveWinShim falls back to null when the shim has no resolvable script entry', (t) => {
  const dir = tmp(t, 'hufu-shim-bad-');
  // 入口文件不存在：不能把 %dp0% 原样交给 spawn。
  const dangling = path.join(dir, 'dangling.cmd');
  fs.writeFileSync(dangling, '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\missing\\cli.js" %*\r\n');
  assert.equal(resolveWinShim(dangling, []), null);
  // 无调用行、只引用无扩展名文件：不猜。
  const noStar = path.join(dir, 'nostar.cmd');
  fs.mkdirSync(path.join(dir, 'esbuild', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'esbuild', 'bin', 'esbuild'), '');
  fs.writeFileSync(noStar, '@ECHO off\r\nSET "_prog=%dp0%\\esbuild\\bin\\esbuild"\r\nECHO done\r\n');
  assert.equal(resolveWinShim(noStar, []), null);
  assert.equal(resolveWinShim(path.join(dir, 'absent.cmd'), []), null);
});

async function runLocalProbe(t: TestContext, root: string, label: string, slotPort: number | undefined, hostPort: string | undefined): Promise<{ receipt: Record<string, unknown>; probe: string }> {
  const runDir = path.join(root, label), worktree = path.join(root, `${label}-wt`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  const probeOut = path.join(runDir, 'probe.txt'), receipt = path.join(runDir, 'receipt.json');
  const mock = path.join(root, 'env-probe.mjs');
  if (!fs.existsSync(mock)) {
    fs.writeFileSync(mock, [
      "import fs from 'node:fs';",
      "fs.readFileSync(0, 'utf8');",
      "fs.writeFileSync(process.env.HUFU_PROBE_OUT, process.env.HUFU_SLOT_PORT ?? 'unset');",
      "console.log('SLOTPORT=' + (process.env.HUFU_SLOT_PORT ?? 'unset'));",
      '',
    ].join('\n'));
  }
  const request = {
    schema_version: 1, ticket_id: `T-${label}`, dispatch_id: `d-${label}`, revision: 1, host: 'local', worktree, branch: 'feat/probe',
    prompt_path: path.join(root, 'prompt.md'), receipt_path: receipt, executor: 'env-probe', role: 'impl',
    ...(slotPort !== undefined ? { slot_port: slotPort } : {}),
  };
  fs.writeFileSync(request.prompt_path, 'probe\n');
  const reqFile = path.join(runDir, 'request.json');
  fs.writeFileSync(reqFile, JSON.stringify(request));
  const env: NodeJS.ProcessEnv = { ...process.env, HUFU_PROBE_OUT: probeOut, HUFU_RUNNER_EXECUTORS_JSON: JSON.stringify({
    'env-probe': { command: process.execPath, args: [mock, 'impl'], family: 'probe', prompt_mode: 'stdin' },
  }) };
  if (hostPort === undefined) delete env.HUFU_SLOT_PORT; else env.HUFU_SLOT_PORT = hostPort;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [LOCAL_RUNNER, 'start', '--request', reqFile], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += String(d); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`local-runner start exited ${code}: ${out}`))));
  });
  const deadline = Date.now() + 20_000;
  let parsed: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    try {
      parsed = JSON.parse(fs.readFileSync(receipt, 'utf8')) as Record<string, unknown>;
      if (parsed.remote !== 'alive') break;
    } catch { /* 回执尚未落盘 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.notEqual(parsed.remote, 'alive', `worker for ${label} must settle`);
  return { receipt: parsed, probe: fs.existsSync(probeOut) ? fs.readFileSync(probeOut, 'utf8') : '' };
}

test('HUFU_SLOT_PORT really reaches the worker child env only when the dispatch carries slot_port', { timeout: 60_000 }, async (t) => {
  const root = tmp(t, 'hufu-slot-env-');
  const withPort = await runLocalProbe(t, root, 'with-port', 3415, undefined);
  assert.equal(withPort.receipt.kind, 'done', JSON.stringify(withPort.receipt));
  assert.equal(withPort.probe, '3415');

  // 无端口票据：宿主残留的 HUFU_SLOT_PORT 不得漏进 Worker。
  const withoutPort = await runLocalProbe(t, root, 'no-port', undefined, '9999');
  assert.equal(withoutPort.receipt.kind, 'done', JSON.stringify(withoutPort.receipt));
  assert.equal(withoutPort.probe, 'unset');
});

test('submit with a golden slot persists slot_port:<ticket_id> in meta (schema_version untouched) and keeps the tips note', async (t) => {
  const { c } = workspace(t);
  const item = (id: string) => ({ id, title: id, branch: `test/${id}`, worktree: path.join(c.cwd, id), base_sha: BASE, allowed_files: [`src/${id}.ts`, `tests/${id}.test.ts`], verify_commands: [['node', '--test', `tests/${id}.test.ts`]] });
  const flag = { mutated: false };
  const single = await runSubmitTicket(c, { ...item('SLOT-A'), slot: 'safe-refactor-guard' }, flag);
  assert.equal(isErr(single), false, text(single));
  const body = JSON.parse(text(single).split('\n')[1]!) as { slot: { ports: Record<string, number> }; ticket: { tips?: string | null } };
  assert.equal(body.slot.ports['SLOT-A'], SLOT_PORT);
  assert.equal(c.store.getMetaJson<number>('slot_port:SLOT-A'), SLOT_PORT);
  assert.equal(c.store.getMetaJson<number>('schema_version'), 5, 'slot ports must not bump schema_version');
  assert.match(body.ticket.tips ?? '', new RegExp(`slot_port: ${SLOT_PORT}（插槽 safe-refactor-guard 错峰端口`));
  assert.deepEqual(slotPortReq(c.store, 'SLOT-A'), { slot_port: SLOT_PORT });

  const wave = await runSubmitWave(c, { kick: false, slot: 'safe-refactor-guard', tickets: [item('SLOT-B'), item('SLOT-C')] }, flag);
  assert.equal(isErr(wave), false, text(wave));
  assert.equal(c.store.getMetaJson<number>('slot_port:SLOT-B'), SLOT_PORT);
  assert.equal(c.store.getMetaJson<number>('slot_port:SLOT-C'), SLOT_PORT + 5);
  const compact = applySlot(c, [{ record: ticket({ id: 'X', allowed_files: ['src/x.ts'] }), deps: [] }], 'std-feature-dual');
  assert.deepEqual(compact.ports, { X: 3100 });

  // 不带插槽的票据不落 meta，请求里也不带端口。
  const plain = await runSubmitTicket(c, { ...item('PLAIN') }, flag);
  assert.equal(isErr(plain), false, text(plain));
  assert.equal(c.store.getMetaJson('slot_port:PLAIN'), null);
  assert.deepEqual(slotPortReq(c.store, 'PLAIN'), {});
});

test('engine reads the persisted slot port when constructing a local dispatch request', async (t) => {
  const { c } = workspace(t);
  c.store.setMetaJson('slot_port:ENGINE-SLOT', 3415);
  let seen: (DispatchRequest & { slot_port?: number }) | undefined;
  t.mock.method(c.adapter, 'start', async (req: DispatchRequest) => {
    seen = req;
    return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
  });
  const engine = new HufuEngine(c.store, c.adapter);
  const request: DispatchRequest = {
    schema_version: 1, ticket_id: 'ENGINE-SLOT', dispatch_id: 'd-engine-slot', revision: 1,
    host: 'local', worktree: c.cwd, branch: 'test/engine-slot', prompt_path: path.join(c.cwd, 'prompt.md'),
    receipt_path: path.join(c.cwd, 'receipt.json'), executor: 'env-probe', role: 'impl',
  };
  await engine.adapter.start(request);
  assert.equal(seen?.slot_port, 3415);
});

test('exception budget: unset limit never blocks; a reached budgets.max_open_cards blocks new submits until cards are settled', async (t) => {
  const { c } = workspace(t);
  const item = (id: string) => ({ id, title: id, branch: `test/${id}`, worktree: path.join(c.cwd, id), base_sha: BASE });
  const flag = { mutated: false };
  const budget = (maxOpenCards?: number) => writeBudget(c, maxOpenCards);

  c.store.putTicket(ticket({ id: 'OPEN-1' }));
  c.store.putCard({ id: 'card:OPEN-1', ticket_id: 'OPEN-1', expected_revision: 1, kind: 'ask', title: '裁决', body: '继续？', options_json: null, decision: null, decided_at: null });
  budget();
  assert.equal(isErr(await runSubmitTicket(c, { ...item('NO-LIMIT') }, flag)), false, 'unset max_open_cards must not block');

  budget(1);
  const blockedTicket = await runSubmitTicket(c, { ...item('BLOCKED') }, flag);
  assert.equal(isErr(blockedTicket), true);
  assert.match(text(blockedTicket), /^exception_budget_reached: 未决裁决卡 1 张已达上限 1（本仓 1）/);
  assert.equal(c.store.getTicket('BLOCKED'), undefined, 'blocked submit must not create the ticket');
  const blockedWave = await runSubmitWave(c, { kick: false, tickets: [item('BLOCKED-W')] }, flag);
  assert.equal(isErr(blockedWave), true);
  assert.match(text(blockedWave), /exception_budget_reached/);

  // 停止与裁决通道不受预算影响：stop 把卡收口后预算释放，新单放行。
  assert.equal((await c.engine.answerCard('card:OPEN-1', 'stop')).ok, true);
  assert.equal(c.store.getTicket('OPEN-1')?.state, 'stopped');
  const allowed = await runSubmitTicket(c, { ...item('AFTER-STOP') }, flag);
  assert.equal(isErr(allowed), false, text(allowed));
  assert.equal(c.store.getTicket('AFTER-STOP')?.state, 'queued');

  budget(2);
  c.store.putTicket(ticket({ id: 'OPEN-2' }));
  c.store.putCard({ id: 'card:OPEN-2', ticket_id: 'OPEN-2', expected_revision: 1, kind: 'ask', title: '裁决', body: '继续？', options_json: null, decision: null, decided_at: null });
  assert.equal(isErr(await runSubmitTicket(c, { ...item('UNDER') }, flag)), false, 'below the limit must pass');
});

test('exception budget rechecks after automatic worktree creation before saving the ticket', async (t) => {
  const { c } = workspace(t);
  writeBudget(c, 1);
  const originalEnsureWorktree = c.adapter.ensureWorktree;
  c.adapter.ensureWorktree = async (_host: string, worktree: string) => {
    c.store.putTicket(ticket({ id: 'OPEN-RACE' }));
    c.store.putCard({ id: 'card:OPEN-RACE', ticket_id: 'OPEN-RACE', expected_revision: 1, kind: 'ask', title: '裁决', body: '继续？', options_json: null, decision: null, decided_at: null });
    return { ok: true, worktree, created: false };
  };
  t.after(() => {
    if (originalEnsureWorktree) c.adapter.ensureWorktree = originalEnsureWorktree;
    else delete c.adapter.ensureWorktree;
  });
  const flag = { mutated: false };
  const blocked = await runSubmitTicket(c, { id: 'RACE', title: 'RACE', branch: 'test/race', base_sha: BASE }, flag);
  assert.equal(isErr(blocked), true);
  assert.match(text(blocked), /^exception_budget_reached: 未决裁决卡 1 张已达上限 1（本仓 1）/);
  assert.equal(c.store.getTicket('RACE'), undefined, 'a card opened during worktree creation must block the final save');
  assert.equal(flag.mutated, false);
});

test('exception budget counts open cards of other recent workspaces read-only and never throws on bad input', async (t) => {
  const { c, dir } = workspace(t);
  const foreign = path.join(dir, 'foreign repo 中文');
  execFileSync('git', ['init', '-b', 'main', foreign], { shell: false, windowsHide: true, stdio: 'ignore' });
  const foreignDbPath = path.join(foreign, '.git', 'hufu', 'hufu.sqlite');
  const foreignStore = new HufuStore(foreignDbPath);
  foreignStore.putTicket(ticket({ id: 'FOREIGN-1' }));
  foreignStore.putCard({ id: 'card:FOREIGN-1', ticket_id: 'FOREIGN-1', expected_revision: 1, kind: 'ask', title: '裁决', body: '继续？', options_json: null, decision: null, decided_at: null });
  foreignStore.db.close();
  const dbDir = path.join(foreign, '.git', 'hufu');
  const listing = () => fs.readdirSync(dbDir).sort().map((name) => { const st = fs.statSync(path.join(dbDir, name)); return `${name}:${st.size}:${st.mtimeMs}`; });
  const before = listing();
  assert.equal(before.length, 1, 'closed store leaves only hufu.sqlite');
  t.after(() => fs.rmSync(foreign, { recursive: true, force: true }));

  const recentFile = path.join(dir, 'recent-workspaces.json');
  const previous = process.env.HUFU_RECENT_WORKSPACES;
  process.env.HUFU_RECENT_WORKSPACES = recentFile;
  t.after(() => { if (previous === undefined) delete process.env.HUFU_RECENT_WORKSPACES; else process.env.HUFU_RECENT_WORKSPACES = previous; });
  fs.writeFileSync(recentFile, JSON.stringify([{ root: foreign, updated_at: new Date().toISOString() }]));

  const item = (id: string) => ({ id, title: id, branch: `test/${id}`, worktree: path.join(c.cwd, id), base_sha: BASE });
  const flag = { mutated: false };
  writeBudget(c, 1);
  const blocked = await runSubmitTicket(c, { ...item('CROSS') }, flag);
  assert.equal(isErr(blocked), true);
  assert.match(text(blocked), new RegExp(`^exception_budget_reached: 未决裁决卡 1 张已达上限 1（本仓 0；其他工作区 ${foreign.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: 1）`));
  assert.equal(c.store.getTicket('CROSS'), undefined);

  // 跨仓读取纯只读：别的仓的库文件不被改写，也不留下 -wal / -shm 派生文件。
  assert.deepEqual(listing(), before);

  // 损坏或指向不存在目录的近期列表：吞错，不阻断。
  fs.writeFileSync(recentFile, '{not json');
  assert.equal(isErr(await runSubmitTicket(c, { ...item('CROSS-BAD-JSON') }, flag)), false);
  fs.writeFileSync(recentFile, JSON.stringify([{ root: path.join(dir, 'missing'), updated_at: new Date().toISOString() }, { root: foreign, updated_at: '2000-01-01T00:00:00.000Z' }]));
  assert.equal(isErr(await runSubmitTicket(c, { ...item('CROSS-MISSING') }, flag)), false, 'stale or missing entries are skipped');
  fs.writeFileSync(recentFile, JSON.stringify([{ root: foreign, updated_at: new Date().toISOString() }, { root: foreign, updated_at: new Date().toISOString() }]));
  assert.match(text(await runSubmitTicket(c, { ...item('CROSS-DUP') }, flag)), /exception_budget_reached: 未决裁决卡 1 张/, 'the same repo listed twice is counted once');
  assert.deepEqual(listing(), before, 'every cross-repo probe above left the foreign db dir untouched');

  // 别的仓有活跃会话（-shm 在）时走普通只读：读得到尚未 checkpoint 的 WAL，不把正在累积的卡漏掉。
  const live = new HufuStore(foreignDbPath);
  t.after(() => { try { live.db.close(); } catch { /* 已在用例内关闭 */ } });
  live.db.exec('PRAGMA wal_autocheckpoint=0');
  live.putTicket(ticket({ id: 'FOREIGN-2' }));
  live.putCard({ id: 'card:FOREIGN-2', ticket_id: 'FOREIGN-2', expected_revision: 1, kind: 'ask', title: '裁决', body: '继续？', options_json: null, decision: null, decided_at: null });
  assert.ok(fs.existsSync(`${foreignDbPath}-shm`), 'live writer keeps the shared-memory index in place');
  writeBudget(c, 2);
  fs.writeFileSync(recentFile, JSON.stringify([{ root: foreign, updated_at: new Date().toISOString() }]));
  assert.match(text(await runSubmitTicket(c, { ...item('CROSS-LIVE') }, flag)), /^exception_budget_reached: 未决裁决卡 2 张已达上限 2（本仓 0；其他工作区 /);
  live.db.close();
});

test('loc gate warns past 650 lines without failing and keeps the 800-line hard error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-loc-yellow-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    // 脚本按 split(/\r?\n/) 计数：N 行正文不带尾换行即计 N。
    const write = (name: string, lines: number) => fs.writeFileSync(path.join(dir, 'src', name), `${'const x = 1;\n'.repeat(lines - 1)}const y = 2;`, 'utf8');
    write('edge.ts', 651);
    const res = spawnSyncLoc(dir);
    assert.equal(res.status, 0);
    assert.match(res.stderr, /\[loc\] WARN: .*edge\.ts has 651 lines \(over 650, max 800\)/);

    write('edge.ts', 650);
    const quiet = spawnSyncLoc(dir);
    assert.equal(quiet.status, 0);
    assert.doesNotMatch(quiet.stderr, /\[loc\] WARN/);

    write('edge.ts', 801);
    const hard = spawnSyncLoc(dir);
    assert.notEqual(hard.status, 0);
    assert.match(hard.stderr, /has 801 lines \(max 800\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function spawnSyncLoc(cwd: string): { status: number; stderr: string } {
  const res = spawnSync(process.execPath, [LOC_SCRIPT], { cwd, encoding: 'utf8', shell: false, windowsHide: true });
  return { status: res.status ?? 1, stderr: res.stderr ?? '' };
}
