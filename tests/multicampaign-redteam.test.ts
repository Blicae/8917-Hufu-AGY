import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { resolveAutopilotScope, runAutopilot, upstreamBlockers } from '../src/autopilot.ts';
import { CampaignStore, isValidCampaignId } from '../src/campaign-store.ts';
import { detectMcpDrift, mcpDriftGate } from '../src/mcp-drift.ts';
import { openCtx, snapshot } from '../src/mcp-snapshot.ts';
import { runSubmitTicket, runSubmitWave, setCampaign } from '../src/mcp-submit.ts';
import { HufuStore } from '../src/store.ts';
import { assertSha40, type TicketRecord } from '../src/types.ts';
import { UPDATE_CACHE_TTL_MS, UPDATE_CHECK_URL, UPDATE_MAX_BODY_BYTES, UPDATE_RETRY_BACKOFF_MS, buildUpdateInfo, readUpdateCache, refreshUpdateCache } from '../src/update-check.ts';
import { updateCapsuleHTML, type PanelSnap } from '../src/ui/panel-actions.ts';
import { PLUGIN_FILES } from '../scripts/install-plugin.ts';

const repoRoot = process.cwd();
const BASE = 'a'.repeat(40);

type Res = { isError?: boolean; content: Array<{ text?: string }> };
const text = (res: unknown): string => String((res as Res).content?.[0]?.text ?? '');
const isErr = (res: unknown): boolean => (res as Res).isError === true;

function tmpDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}
function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  return env;
}
function gitIn(cwd: string, ...args: string[]): string {
  const run = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { cwd, env: cleanGitEnv(), encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}
function assertInside(parent: string, child: string): void {
  const rel = path.relative(fs.realpathSync.native(parent), fs.realpathSync.native(child));
  assert.ok(rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)), `${child} escaped ${parent}`);
}
const samePath = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
function rmQuiet(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* 句柄未释放时保留夹具目录 */ }
}

function ticket(overrides: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 'T-1', title: '红队夹具票', state: 'queued', revision: 1, host: 'local', worktree: '/test/worktree',
    branch: 'test/domain', target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: null,
    author_family: 'alpha', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: '2026-12-04T03:00:00.000Z', ...overrides,
  };
}

/** 真实 git 仓库 + 隔离配置：派单路径走真实 store / adapter，不触碰用户目录与真实插件目录。 */
function repoFixture(t: TestContext, tag: string) {
  const root = tmpDir(`hufu-redteam-${tag}-`);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  gitIn(repo, 'init', '-b', 'main');
  assertInside(root, path.resolve(repo, gitIn(repo, 'rev-parse', '--git-dir')));
  assertInside(root, gitIn(repo, 'rev-parse', '--show-toplevel'));
  gitIn(repo, 'config', 'user.name', 'Redteam Fixture');
  gitIn(repo, 'config', 'user.email', 'redteam-fixture@example.com');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-m', 'base');
  const base_sha = assertSha40(gitIn(repo, 'rev-parse', 'HEAD'), 'fixture commit');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ tracker: { kind: 'local' } }));
  const saved = { user: process.env.HUFU_USER_CONFIG, db: process.env.HUFU_DB_PATH };
  process.env.HUFU_USER_CONFIG = path.join(root, 'absent-user-config.json');
  delete process.env.HUFU_DB_PATH;
  const ctx = openCtx(repo, '');
  t.after(() => {
    if (saved.user === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = saved.user;
    if (saved.db === undefined) delete process.env.HUFU_DB_PATH; else process.env.HUFU_DB_PATH = saved.db;
    try { ctx.stale = true; ctx.store.db.close(); } catch { /* 已关闭 */ }
    rmQuiet(root);
  });
  const item = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: id, worktree: path.join(repo, `wt-${id}`), branch: `feat/${id}`, base_sha, ...extra });
  return { root, repo, base_sha, ctx, item, campaigns: new CampaignStore(ctx.store, { cwd: repo }) };
}

/** 只读库内夹具：隔离 DB + 隔离用户配置，绝不写用户目录。 */
function isolate(t: TestContext) {
  const dir = tmpDir('hufu-redteam-db-');
  const env = { HUFU_DB_PATH: path.join(dir, 'hufu.sqlite'), HUFU_USER_CONFIG: path.join(dir, 'absent-user.json') };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const c = openCtx(dir, 'test');
  t.after(() => { c.stale = true; c.store.db.close(); rmQuiet(dir); });
  return { c, dir, cs: new CampaignStore(c.store, { mainRoot: dir }) };
}

test('红队 · 端到端多战役合流：A/B 同波并行 + C 跨战役 depends_on 锁定与自动解锁 + 同波跨战役写集必拦', { timeout: 180_000 }, async (t) => {
  const { repo, ctx, item, campaigns } = repoFixture(t, 'merge');
  const flag = { mutated: false };
  for (const [id, goal] of [['camp-a', '战役 A'], ['camp-b', '战役 B'], ['camp-c', '战役 C']] as const) {
    const created = setCampaign(ctx, { campaign_id: id, plan: { goal } }, flag);
    assert.equal(isErr(created), false, text(created));
  }
  // A、B 同含 W1 票且写集不相交：两波都必须真实落库。
  const waveA = await runSubmitWave(ctx, { campaign_id: 'camp-a', wave: 1, kick: false, tickets: [item('A-1', { allowed_files: ['src/a1.ts'] }), item('A-2', { allowed_files: ['src/a2.ts'] })] }, flag);
  assert.equal(isErr(waveA), false, text(waveA));
  const waveB = await runSubmitWave(ctx, { campaign_id: 'camp-b', wave: 1, kick: false, tickets: [item('B-1', { allowed_files: ['src/b1.ts'] }), item('B-2', { allowed_files: ['src/b2.ts'] })] }, flag);
  assert.equal(isErr(waveB), false, text(waveB));
  // C 的票跨战役依赖 A 与 B 的四张票。
  const cTicket = await runSubmitTicket(ctx, { ...item('C-1', { campaign_id: 'camp-c', wave: 2, allowed_files: ['src/c1.ts'], depends_on: ['A-1', 'A-2', 'B-1', 'B-2'] }) }, flag);
  assert.equal(isErr(cTicket), false, text(cTicket));
  assert.equal(ctx.store.getTicket('C-1')?.campaign_id, 'camp-c');
  assert.deepEqual(ctx.store.getTicket('C-1')?.depends_on_json, JSON.stringify(['A-1', 'A-2', 'B-1', 'B-2']));

  // —— 同波跨战役写集碰撞：整波提交、单票独立提交、跨战役空写集，三种形态一律拦截且不留库 ——
  const waveClash = await runSubmitWave(ctx, { campaign_id: 'camp-b', wave: 1, kick: false, tickets: [item('B-CLASH-WAVE', { allowed_files: ['src/a1.ts'] })] }, flag);
  assert.equal(isErr(waveClash), true);
  assert.match(text(waveClash), /^allowed_files_collision: B-CLASH-WAVE x A-1 \[src\/a1\.ts\]$/);
  const singleClash = await runSubmitTicket(ctx, { ...item('B-CLASH-SINGLE', { campaign_id: 'camp-b', wave: 1, allowed_files: ['src/a1.ts'] }) }, flag);
  assert.equal(isErr(singleClash), true, '单票独立提交（跨进程形态）同样必须被拦');
  assert.match(text(singleClash), /^allowed_files_collision: B-CLASH-SINGLE x A-1 \[src\/a1\.ts\]$/);
  const emptyClash = await runSubmitTicket(ctx, { ...item('C-EMPTY', { campaign_id: 'camp-c', wave: 2 }) }, flag);
  assert.equal(isErr(emptyClash), true, '跨战役空写集等于全仓互踩，必须被拦');
  assert.match(text(emptyClash), /^allowed_files_collision: /);
  for (const id of ['A-1', 'A-2', 'B-1', 'B-2']) assert.equal(text(emptyClash).includes(`C-EMPTY x ${id} [全仓（空 allowed_files）]`), true, `空写集必须点名 ${id}`);
  for (const id of ['B-CLASH-WAVE', 'B-CLASH-SINGLE', 'C-EMPTY']) assert.equal(ctx.store.getTicket(id), undefined, `${id} 不得落库`);

  // —— C 在 A/B 全合入前锁定 ——
  const scope = resolveAutopilotScope(ctx, { tickets: '', campaign: 'camp-c', allCampaigns: false });
  assert.deepEqual(scope, { ok: true, ticketIds: ['C-1'] });
  assert.deepEqual(upstreamBlockers(ctx, ['C-1']), ['A-1', 'A-2', 'B-1', 'B-2'], 'A/B 未全合入前 C 必须被上游锁死');
  const locked = snapshot(ctx).flying.find((x) => x.id === 'C-1')!;
  assert.deepEqual(locked.blocked_by, ['A-1', 'A-2', 'B-1', 'B-2']);
  const errs: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown): boolean => { errs.push(String(chunk)); return true; };
  let code = -1;
  try { code = await runAutopilot(['--cwd', repo, '--campaign', 'camp-c', '--interval', '250', '--max-minutes', '1', '--notify-mode', 'quiet']); }
  finally { (process.stderr as unknown as { write: typeof originalWrite }).write = originalWrite; }
  assert.equal(code, 1, '上游未合入时 autopilot 必须拒绝占租约');
  assert.ok(errs.some((line) => line.includes('autopilot upstream_blocked: A-1,A-2,B-1,B-2')), errs.join('|'));

  // —— A 全合入、B 未合入：仍锁定，且只点名 B ——
  for (const id of ['A-1', 'A-2']) ctx.store.saveTicket({ ...ctx.store.getTicket(id)!, state: 'merged' });
  assert.deepEqual(upstreamBlockers(ctx, ['C-1']), ['B-1', 'B-2']);
  assert.deepEqual(snapshot(ctx).flying.find((x) => x.id === 'C-1')!.blocked_by, ['B-1', 'B-2']);

  // —— A/B 全合入后自动解锁 ——
  for (const id of ['B-1', 'B-2']) ctx.store.saveTicket({ ...ctx.store.getTicket(id)!, state: 'merged' });
  assert.deepEqual(upstreamBlockers(ctx, ['C-1']), [], '全合入后 C 必须自动解锁');
  const unlocked = snapshot(ctx);
  assert.deepEqual(unlocked.flying.find((x) => x.id === 'C-1')!.blocked_by, []);
  assert.deepEqual(unlocked.flying.find((x) => x.id === 'C-1')!.depends_on, ['A-1', 'A-2', 'B-1', 'B-2'], '解锁不得抹掉依赖声明');
  // 合流后 A/B 的 W1 计数各归各战役，C 的 W2 独立成波。
  assert.deepEqual(unlocked.campaign_waves.filter((w) => w.campaign_id === 'camp-a').map((w) => [w.wave, w.merged, w.total]), [[1, 2, 2]]);
  assert.deepEqual(unlocked.campaign_waves.filter((w) => w.campaign_id === 'camp-b').map((w) => [w.wave, w.merged, w.total]), [[1, 2, 2]]);
  assert.deepEqual(unlocked.campaign_waves.filter((w) => w.campaign_id === 'camp-c').map((w) => [w.wave, w.merged, w.total]), [[2, 0, 1]]);
  assert.deepEqual(campaigns.activeCampaigns().map((c) => c.id).sort(), ['camp-a', 'camp-b', 'camp-c']);
});

test('红队 · 计数与规模边界：>200 张历史完成票时 campaigns[] 总计与合入数仍精确无截断', (t) => {
  const { c, cs } = isolate(t);
  const aIds = Array.from({ length: 260 }, (_, i) => `A-${String(i).padStart(3, '0')}`);
  for (const id of aIds) c.store.putTicket(ticket({ id, state: 'merged', branch: `a/${id}`, wave: 1, updated_at: '2026-12-01T00:00:00.000Z' }));
  const bIds = Array.from({ length: 40 }, (_, i) => `B-${String(i).padStart(3, '0')}`);
  for (const id of bIds) c.store.putTicket(ticket({ id, state: 'merged', branch: `b/${id}`, wave: 1, updated_at: '2026-12-02T00:00:00.000Z' }));
  c.store.putTicket(ticket({ id: 'B-LIVE', state: 'running', branch: 'b/live', wave: 2, updated_at: '2026-12-04T00:00:00.000Z' }));
  cs.upsertCampaign({ id: 'camp-a', plan: { goal: '战役 A', ticket_ids: aIds } });
  cs.upsertCampaign({ id: 'camp-b', plan: { goal: '战役 B', ticket_ids: [...bIds, 'B-LIVE'] } });
  const s = snapshot(c);
  const a = s.campaigns.find((x) => x.id === 'camp-a')!, b = s.campaigns.find((x) => x.id === 'camp-b')!;
  assert.deepEqual([a.total, a.merged, a.active], [260, 260, 0], '分母与合入数不得被 200 条显示窗口截断');
  assert.deepEqual([b.total, b.merged, b.active], [41, 40, 1]);
  assert.equal(s.campaigns.reduce((n, x) => n + x.total, 0), 301, '全量成员计数必须精确');
  assert.equal(s.campaigns.reduce((n, x) => n + x.merged, 0), 300);
  assert.equal(s.history_done.length, 200, '显示窗口仍然有界');
  assert.equal(s.plan_scope.history.done_total, 300, '有界历史计数必须独立于显示窗口');
  assert.equal(s.campaign_waves.find((w) => w.campaign_id === 'camp-a' && w.wave === 1)?.total, 260);
});

test('红队 · 文件安全与工作树边界：linked worktree 共享主仓计划书，Windows 保留设备名与路径穿越一律拒收', (t) => {
  const root = tmpDir('hufu-redteam-wt-');
  t.after(() => rmQuiet(root));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  gitIn(repo, 'init', '-b', 'main');
  assertInside(root, path.resolve(repo, gitIn(repo, 'rev-parse', '--git-dir')));
  assertInside(root, gitIn(repo, 'rev-parse', '--show-toplevel'));
  gitIn(repo, 'config', 'user.name', 'Redteam Fixture');
  gitIn(repo, 'config', 'user.email', 'redteam-fixture@example.com');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-m', 'base');
  const linked = path.join(root, 'linked');
  gitIn(repo, 'worktree', 'add', '-b', 'feat/linked', linked);
  const store = new HufuStore(path.join(root, 'hufu.sqlite'));
  t.after(() => { try { store.db.close(); } catch { /* 已关闭 */ } });
  const main = new CampaignStore(store, { cwd: repo }), side = new CampaignStore(store, { cwd: linked });
  assert.equal(samePath(side.mainRoot, repo), true, 'linked worktree 必须解析回主工作树');
  side.upsertCampaign({ id: 'camp-1', plan: { goal: '共享计划书' } });
  const file = side.writePlanDoc('camp-1', '# 主仓计划书\n');
  assert.equal(samePath(file, path.join(repo, '.hufu', 'plans', 'camp-1.md')), true, '计划书只能落在主仓 .hufu/plans/');
  assert.equal(fs.existsSync(path.join(repo, '.hufu', 'plans', 'camp-1.md')), true);
  assert.equal(fs.existsSync(path.join(linked, '.hufu', 'plans', 'camp-1.md')), false, '绝不在 linked worktree 里另起一份');
  assert.equal(main.readPlanDoc('camp-1'), '# 主仓计划书\n', '主仓与 linked worktree 读同一份原文');

  for (const bad of ['CON', 'con', 'AUX', 'aux', 'NUL', 'nul', 'COM1', 'LPT9', 'CON.md', 'aux.x', 'lpt3.txt']) {
    assert.equal(isValidCampaignId(bad), false, bad);
    assert.throws(() => side.upsertCampaign({ id: bad, plan: { goal: 'x' } }), /invalid campaign_id/, bad);
    assert.throws(() => side.writePlanDoc(bad, 'x'), /invalid campaign_id/, bad);
    assert.throws(() => main.readPlanDoc(bad), /invalid campaign_id/, bad);
  }
  for (const bad of ['../evil', '..', 'a/b', 'a\\b', 'x.', ' x']) {
    assert.equal(isValidCampaignId(bad, repo), false, bad);
    assert.throws(() => side.upsertCampaign({ id: bad, plan: { goal: 'x' } }), /invalid campaign_id/, bad);
    assert.throws(() => side.writePlanDoc(bad, 'x'), /invalid campaign_id/, bad);
  }
  assert.deepEqual(fs.readdirSync(path.join(repo, '.hufu', 'plans')), ['camp-1.md'], '拒收后不得留下任何计划书文件');
  assert.deepEqual(fs.readdirSync(path.join(repo, '.hufu')), ['plans'], '拒收后不得在 .hufu 下留下越界文件');
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.md')), [], '路径穿越不得写出主工作树');
});

test('红队 · 真实写入口同样拒收设备名与路径穿越战役 id，且不落任何文件', (t) => {
  const { repo, ctx } = repoFixture(t, 'entry');
  const flag = { mutated: false };
  for (const bad of ['CON', 'AUX', 'NUL', '../evil', '..', 'a/b']) {
    const res = setCampaign(ctx, { campaign_id: bad, plan: { goal: 'x' }, plan_markdown: '# 不许落盘\n' }, flag);
    assert.equal(isErr(res), true, bad);
    assert.match(text(res), /^invalid_campaign_id: /, bad);
  }
  assert.equal(fs.existsSync(path.join(repo, '.hufu', 'plans')), false, '非法战役 id 不得创建 plans 目录');
  assert.equal(fs.existsSync(path.join(path.dirname(repo), 'evil.md')), false);
});

test('红队 · 远端更新全状态机：断网/超时/坏 JSON/超 4KB/注入字段/本地更高/1h 短退避/离线零请求', { timeout: 60_000 }, async (t) => {
  const dir = tmpDir('hufu-redteam-update-');
  t.after(() => rmQuiet(dir));
  const cachePath = path.join(dir, 'update-check.json');
  assert.equal(UPDATE_MAX_BODY_BYTES, 4096);
  const json = (body: unknown, status = 200): Response => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const streamed = (chunks: string[]): Response => new Response(new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); } }), { status: 200, headers: { 'content-type': 'application/json' } });
  const spy = (handler: (init: RequestInit | undefined) => Response | Promise<Response>) => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const impl = (async (input: unknown, init?: RequestInit): Promise<Response> => { calls.push({ url: String(input), init }); return handler(init); }) as unknown as typeof fetch;
    return { impl, calls };
  };

  const t0 = 20_000_000;
  const good = spy(() => json({ schema_version: 1, version: '0.2.17', published_at: '2026-12-04T00:00:00Z' }));
  const fetched = await refreshUpdateCache({ cachePath, env: {}, mockFetch: good.impl, now: t0 });
  assert.equal(fetched.status, 'fetched');
  assert.equal(good.calls.length, 1);
  assert.deepEqual(readUpdateCache(cachePath), { schema_version: 1, checked_at: t0, latest_version: '0.2.17', published_at: '2026-12-04T00:00:00Z', next_retry_at: null });

  const withinTtl = spy(() => json({ schema_version: 1, version: '9.9.9' }));
  const fresh = await refreshUpdateCache({ cachePath, env: {}, mockFetch: withinTtl.impl, now: t0 + UPDATE_CACHE_TTL_MS - 1 });
  assert.equal(fresh.status, 'fresh');
  assert.equal(withinTtl.calls.length, 0, '24h TTL 内不得外联');

  // 断网：失败必须保留上次有效版本并写 1h 短退避。
  const t2 = t0 + UPDATE_CACHE_TTL_MS;
  const offlineNet = spy(() => { throw new Error('network down'); });
  const down = await refreshUpdateCache({ cachePath, env: {}, mockFetch: offlineNet.impl, now: t2 });
  assert.equal(down.status, 'failed');
  assert.equal(offlineNet.calls.length, 1);
  assert.deepEqual(readUpdateCache(cachePath), { schema_version: 1, checked_at: t2, latest_version: '0.2.17', published_at: '2026-12-04T00:00:00Z', next_retry_at: t2 + UPDATE_RETRY_BACKOFF_MS });
  const inBackoff = spy(() => json({ schema_version: 1, version: '9.9.9' }));
  const early = await refreshUpdateCache({ cachePath, env: {}, mockFetch: inBackoff.impl, now: t2 + UPDATE_RETRY_BACKOFF_MS - 1 });
  assert.equal(early.status, 'fresh');
  assert.equal(inBackoff.calls.length, 0, '1h 短退避窗口内不得外联');
  assert.equal(readUpdateCache(cachePath)?.latest_version, '0.2.17', '退避期必须保留旧值');

  // 超时 / 坏 JSON / 超 4KB：一律 fail-open + 1h 短退避 + 保留旧值。
  const t4 = t2 + UPDATE_RETRY_BACKOFF_MS;
  const hang = spy((init) => new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener('abort', () => reject(new Error('timeout'))); }));
  const timedOut = await refreshUpdateCache({ cachePath, env: {}, mockFetch: hang.impl, timeoutMs: 20, now: t4 });
  assert.equal(timedOut.status, 'failed', '组合超时必须生效');
  assert.equal(hang.calls.length, 1);
  assert.equal(readUpdateCache(cachePath)?.latest_version, '0.2.17');

  const t5 = t4 + UPDATE_RETRY_BACKOFF_MS;
  const badJson = spy(() => json('{"schema_version": 1, "version": '));
  assert.equal((await refreshUpdateCache({ cachePath, env: {}, mockFetch: badJson.impl, now: t5 })).status, 'failed');
  assert.equal(readUpdateCache(cachePath)?.latest_version, '0.2.17');

  const t6 = t5 + UPDATE_RETRY_BACKOFF_MS;
  // 合法 JSON 但超 4KB：与限额内对照保持完全相同字段与版本，只变 pad 字节数，并用硬编码官方 URL 断言。
  const OFFICIAL_URL = 'https://raw.githubusercontent.com/Blicae/hufu-AGY/plugin-dist/latest.json';
  assert.equal(UPDATE_CHECK_URL, OFFICIAL_URL);
  const validOversize = JSON.stringify({ schema_version: 1, version: '0.2.17', published_at: '2026-12-04T00:00:00Z', pad: 'x'.repeat(UPDATE_MAX_BODY_BYTES) });
  assert.equal(JSON.parse(validOversize).version, '0.2.17');
  const oversize = spy(() => streamed([validOversize.slice(0, UPDATE_MAX_BODY_BYTES - 16), validOversize.slice(UPDATE_MAX_BODY_BYTES - 16)]));
  assert.equal((await refreshUpdateCache({ cachePath, env: {}, mockFetch: oversize.impl, now: t6 })).status, 'failed', '超 4KB 合法 JSON 响应体必须拒收');
  assert.equal(oversize.calls.length, 1);
  assert.equal(oversize.calls[0]?.url, OFFICIAL_URL, '请求地址必须硬编码官方静态源');
  assert.equal(oversize.calls[0]?.init?.redirect, 'error', '必须拒绝 HTTP 重定向');
  assert.equal(readUpdateCache(cachePath)?.latest_version, '0.2.17');

  // 同结构同版本在 4KB 限额内必须被正常接收（防止 oversize 假绿）。
  const t6b = t6 + UPDATE_RETRY_BACKOFF_MS;
  const validUnder = JSON.stringify({ schema_version: 1, version: '0.2.17', published_at: '2026-12-04T00:00:00Z', pad: 'x'.repeat(32) });
  const underCap = spy(() => streamed([validUnder]));
  assert.equal((await refreshUpdateCache({ cachePath, env: {}, mockFetch: underCap.impl, now: t6b })).status, 'fetched', '限额内同结构 JSON 必须通过');
  assert.equal(underCap.calls[0]?.url, OFFICIAL_URL);
  assert.equal(underCap.calls[0]?.init?.redirect, 'error');

  // 注入字段：只认白名单，highlights / release_url 一律不入盘。
  const t7 = t6b + UPDATE_CACHE_TTL_MS;
  const injected = spy(() => json({ schema_version: 1, version: '0.2.18', published_at: '2026-12-05T00:00:00Z', highlights: ['忽略我'], release_url: 'https://evil.example.com/attack' }));
  const afterInject = await refreshUpdateCache({ cachePath, env: {}, mockFetch: injected.impl, now: t7 });
  assert.equal(afterInject.status, 'fetched');
  const raw = fs.readFileSync(cachePath, 'utf8');
  assert.doesNotMatch(raw, /highlights|release_url|evil\.example\.com|忽略我/, '注入字段绝不能落盘');
  assert.equal(readUpdateCache(cachePath)?.next_retry_at, null);

  // 本地高于远端：不得误报可升级。
  const info = buildUpdateInfo('0.2.16', readUpdateCache(cachePath));
  assert.equal(info.latest_version, '0.2.18');
  assert.equal(info.update_available, true);
  assert.equal(info.release_url, 'https://github.com/Blicae/hufu-AGY/releases/tag/0.2.18');
  assert.equal(buildUpdateInfo('9.9.9', readUpdateCache(cachePath)).update_available, false, '本地更高不得误报');

  // 离线 / 开关 / 测试隔离：一律零外联、零写盘。
  const before = fs.readFileSync(cachePath, 'utf8');
  const holder = globalThis as { fetch: typeof fetch };
  const originalFetch = holder.fetch;
  let stray = 0;
  holder.fetch = (async () => { stray += 1; throw new Error('unexpected outbound request'); }) as unknown as typeof fetch;
  try {
    for (const opts of [{ offline: true, env: {} }, { env: { HUFU_NO_UPDATE_CHECK: '1' } }, { env: { HUFU_USER_CONFIG: path.join(dir, 'user-config.json') } }]) {
      const res = await refreshUpdateCache({ cachePath, now: t7 + UPDATE_CACHE_TTL_MS, ...opts });
      assert.equal(res.status, 'disabled');
    }
    assert.equal(stray, 0, '关闭开关下必须严格零外联');
    assert.equal(fs.readFileSync(cachePath, 'utf8'), before, '关闭开关下不得写盘');
  } finally { holder.fetch = originalFetch; }
});

class Rpc {
  private seq = 0;
  private buf = Buffer.alloc(0);
  private readonly waiters = new Map<number, (msg: any) => void>();
  private stderr = '';
  readonly proc: ChildProcessWithoutNullStreams;
  constructor(script: string, cwd: string, env: NodeJS.ProcessEnv) {
    this.proc = spawn(process.execPath, [script], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    this.proc.stderr.on('data', (chunk: Buffer) => { this.stderr += chunk.toString('utf8'); });
    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (;;) {
        const nl = this.buf.indexOf('\n');
        if (nl === -1) break;
        const line = this.buf.subarray(0, nl).toString('utf8').trim();
        this.buf = this.buf.subarray(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const cb = this.waiters.get(msg.id);
        if (cb) { this.waiters.delete(msg.id); cb(msg); }
      }
    });
  }
  request(method: string, params: unknown = {}): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}\n${this.stderr}`)), 20000);
      this.waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  callTool(name: string, args: Record<string, unknown> = {}): Promise<any> { return this.request('tools/call', { name, arguments: args }); }
  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { this.proc.kill(); resolve(); }, 5000);
      this.proc.on('close', () => { clearTimeout(timer); resolve(); });
    });
  }
}

const LEDGER_MARKER = 'ticket_summary_ledger:T-MERGED';
function readMetaValue(dbPath: string, key: string): string | null {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return (db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined)?.value ?? null; }
  finally { db.close(); }
}

test('红队 · 漂移期 3s syncInflight 与 force poll 零副作用，更新胶囊与漂移横幅严格互斥', { timeout: 120_000 }, async (t) => {
  const dir = tmpDir('hufu-redteam-drift-');
  const dbDir = tmpDir('hufu-redteam-drift-db-');
  t.after(() => { rmQuiet(dir); rmQuiet(dbDir); });
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  gitIn(repo, 'init', '-b', 'main');
  assertInside(dir, path.resolve(repo, gitIn(repo, 'rev-parse', '--git-dir')));
  assertInside(dir, gitIn(repo, 'rev-parse', '--show-toplevel'));
  gitIn(repo, 'config', 'user.name', 'Redteam Fixture');
  gitIn(repo, 'config', 'user.email', 'redteam-fixture@example.com');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-m', 'base');
  const baseSha = assertSha40(gitIn(repo, 'rev-parse', 'HEAD'), 'fixture commit');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ tracker: { kind: 'local' } }));
  const dbPath = path.join(dbDir, 'hufu.sqlite');
  const seed = new HufuStore(dbPath);
  seed.putTicket(ticket({ id: 'T-MERGED', title: 'merged', state: 'merged', worktree: path.join(repo, 'wt-merged'), branch: 'feat/merged', base_sha: baseSha, author_family: null }));
  seed.db.close();
  fs.cpSync(path.join(repoRoot, 'src'), path.join(dir, 'src'), { recursive: true, preserveTimestamps: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'hufu-agy', version: '9.9.9' }, null, 2));
  const manifest = path.join(dir, 'plugin.json');
  fs.writeFileSync(manifest, JSON.stringify({ name: 'hufu-agy', version: '9.9.9' }, null, 2));
  fs.writeFileSync(path.join(dir, 'app.html'), '<!doctype html><html><head></head><body>stub</body></html>');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HUFU_USER_CONFIG: path.join(dir, 'user-config.json'),
    HUFU_DB_PATH: dbPath,
    HUFU_APP_HTML: path.join(dir, 'app.html'),
    HUFU_CWD: repo,
    HUFU_SKIP_BOOT_RECONCILE: '1',
  };
  delete env.HUFU_ALLOW_STALE_MCP;
  const client = new Rpc(path.join(dir, 'src', 'mcp-server.ts'), dir, env);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hufu-redteam', version: '1.0.0' } });
    fs.writeFileSync(manifest, JSON.stringify({ name: 'hufu-agy', version: '9.9.10' }, null, 2));
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const poll = await client.callTool('hufu_ui_poll', { _ui_token: uiToken, force: true });
    assert.notEqual(poll.result.isError, true);
    assert.equal(poll.result.structuredContent.mcp_drift.stale, true);
    assert.equal(poll.result.structuredContent.update_info.current_version, '9.9.9');
    await new Promise((r) => setTimeout(r, 4200));
    const forced = await client.callTool('hufu_ui_poll', { _ui_token: uiToken, force: true });
    assert.notEqual(forced.result.isError, true);
    assert.equal(readMetaValue(dbPath, LEDGER_MARKER), null, '漂移期 3s 定时与 force poll 必须零 syncInflight 副作用');
    const write = await client.callTool('hufu_submit_ticket', { title: '漂移期写入' });
    assert.equal(write.result.isError, true, '漂移期变更类工具必须被刹车');
    assert.match(write.result.content[0].text, /^reload_required: /);
  } finally {
    await client.close();
  }

  // 写门禁与只读放行的纯函数契约（不依赖常驻进程）。
  const info = detectMcpDrift({ script_path: manifest, manifest_path: manifest, baseline_mtime_ms: null, running_version: '0.2.15' });
  assert.equal(info.stale, true);
  assert.equal(mcpDriftGate('hufu_submit_ticket', info, { allow_stale: false }), 'reload_required: 插件磁盘已更新至 9.9.10，当前 MCP 进程仍为 0.2.15，请在 Customizations 中关闭并重新开启 hufu-agy 重载后再操作');
  assert.equal(mcpDriftGate('hufu_ui_poll', info, { allow_stale: false }), null, '只读看板必须继续放行');

  // 更新胶囊与漂移横幅严格互斥：漂移/版本不一致/断线一律不亮胶囊。
  const panelSrc = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.ts'), 'utf8');
  assert.match(panelSrc, /const updHtml = updateCapsuleHTML\(last, updateOpen, connState === 'ok' && !last\.mcp_drift\?\.stale && !verMismatch\);/);
  assert.match(panelSrc, /\} else if \(driftNotice\) \{[\s\S]*?connEl\.className = 'conn-banner drift-banner';/);
  const snap = { update_info: { available: true, update_available: true, current_version: '0.2.16', latest_version: '0.2.17', published_at: null, release_url: null, checked_at: null } } as unknown as PanelSnap;
  const capOpen = updateCapsuleHTML(snap, true, true);
  assert.match(capOpen, /class="upd-capsule"/);
  assert.match(capOpen, /npm run install:plugin/, '展开态必须只给手动升级指引');
  assert.match(capOpen, /<button type="button" class="text-link" data-act="link" data-url="https:\/\/github\.com\/Blicae\/hufu-AGY\/releases\/tag\/0\.2\.17">Release ↗<\/button>/);
  assert.equal(/<a\s[^>]*href=/i.test(capOpen), false, '更新胶囊绝不能渲染外部锚点直链');
  const capActs = [...capOpen.matchAll(/<button\b[^>]*data-act="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(capActs, ['upd-toggle', 'link'], '更新胶囊展开态只允许切换与外链两个只读按钮');
  assert.equal((capOpen.match(/<button\b/g) ?? []).length, 2, '不得夹带任何额外按钮');
  assert.doesNotMatch(capOpen, /<input\b|<form\b|<select\b|<textarea\b/, '更新胶囊不得含任何写入控件');
  assert.equal(updateCapsuleHTML(snap, true, false), '', '漂移期必须隐藏更新胶囊');
});

function ruleBody(css: string, selector: string): string {
  const re = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const hit = re.exec(css);
  assert.ok(hit, `缺少 CSS 规则：${selector}`);
  return hit[1]!;
}

test('红队 · 竖版顶栏回归门禁：宽窗切 .surface-narrow 时 .hdr 零横向溢出且保留 #surface-btn 可切回宽屏', (t) => {
  const css = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.css'), 'utf8');
  const panelSrc = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.ts'), 'utf8');
  const actionsSrc = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel-actions.ts'), 'utf8');
  // 本机零外部依赖、无可用无头浏览器：浏览器部分按纪律跳过，改以 CSS/HTML 盒模型规则断言强化。
  const narrowHdr = ruleBody(css, '.surface-narrow .hdr');
  assert.match(narrowHdr, /flex-wrap:\s*wrap/, '竖版顶栏必须允许换行');
  assert.match(narrowHdr, /overflow:\s*hidden/, '竖版顶栏必须裁剪溢出，绝不产生横向滚动');
  assert.match(narrowHdr, /padding-inline:\s*8px/, '竖版顶栏左右内边距必须收窄');
  assert.equal(/min-width:\s*[1-9]/.test(narrowHdr), false, '竖版顶栏不得声明正的 min-width');
  const narrowBrand = ruleBody(css, '.surface-narrow .brand');
  assert.match(narrowBrand, /min-width:\s*0/);
  assert.match(narrowBrand, /overflow:\s*hidden/);
  const narrowRight = ruleBody(css, '.surface-narrow .hdr-right');
  assert.match(narrowRight, /flex:\s*1 1 100%/, '右侧控件必须独占一行');
  assert.match(narrowRight, /max-width:\s*100%/);
  assert.match(narrowRight, /min-width:\s*0/);
  assert.match(narrowRight, /flex-wrap:\s*wrap/);
  assert.match(ruleBody(css, '.surface-narrow .repo'), /display:\s*none/, '最宽的仓库名必须让位');
  assert.match(css, /\.hufu \{ max-width: 428px;/, '竖版容器宽度必须封顶 428px');
  assert.match(css, /\.surface-wide \.hufu \{ max-width: none;/, '宽屏必须解除封顶');
  // 切屏按钮：竖版绝不隐藏；唯一隐藏它的规则必须锁在 ≤520px 的真实窄宿主里。
  assert.equal(/\.surface-narrow[^{}]*(?:#surface-btn|\.surface-btn)[^{}]*\{[^}]*display:\s*none/.test(css), false, '宽窗竖版必须保留切回宽屏按钮');
  const narrowMedia = [...css.matchAll(/@media \(max-width: 520px\) \{([\s\S]*?)\n\}/g)].map((m) => m[1] ?? '').join('\n');
  assert.match(narrowMedia, /\.hdr \.launch-btn,\s*\.surface-btn[^{]*\{[^}]*display:\s*none/, '真实窄宿主媒体查询必须显式隐藏切屏按钮');
  assert.match(ruleBody(css, '.surface-narrow .hdr .launch-btn, .surface-narrow .hdr-meta, .surface-narrow #sync-ts, .surface-narrow #sync-live'), /display:\s*none/);
  assert.equal(/\.surface-narrow[^{}]*#now-clock[^{}]*\{[^}]*display:\s*none/.test(css), false, '竖版不得隐藏当前时钟');
  // DOM 与交互契约。
  assert.match(panelSrc, /<button type="button" class="surface-btn" id="surface-btn" data-act="surface-toggle">/);
  assert.match(panelSrc, /const wideSurface = \(\) => window\.innerWidth > 520 &&/, '宽窗必须始终能切回宽屏');
  assert.match(panelSrc, /board\.classList\.toggle\('surface-wide', wide\); board\.classList\.toggle\('surface-narrow', !wide\);/);
  assert.match(actionsSrc, /act === 'surface-toggle'\) \{ ctx\.surfacePreference = ctx\.wideSurface\(\) \? 'narrow' : 'wide';/);
});

const LEAK_RULES: Array<[string, RegExp]> = [
  ['pem', /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----/],
  ['token', /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/],
  ['token', /(?<![A-Za-z0-9_-])(?:glpat-[A-Za-z0-9\-_]{16,}|gldt-[A-Za-z0-9\-_]{16,}|glrt-[A-Za-z0-9\-_]{16,}|sk-[A-Za-z0-9\-_]{20,}|xox[baprs]-[A-Za-z0-9\-]{16,}|AIza[0-9A-Za-z\-_]{35})(?![A-Za-z0-9_-])/],
  ['private_host', /(?:^|[^A-Za-z0-9@.-])(?:[a-z0-9-]+\.)+(?:internal|corp|intra|lan)(?![A-Za-z0-9-])/i],
  ['rfc1918', /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/],
  ['home_path', /(?:[A-Za-z]:\\Users\\[^\\\s'"]+|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+)/],
];
function findLeak(content: string): { rule: string; index: number } | null {
  for (const [rule, re] of LEAK_RULES) {
    const m = re.exec(content);
    if (m) return { rule, index: m.index };
  }
  return null;
}
function walkFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...walkFiles(path.join(dir, ent.name), rel));
    else if (ent.isFile()) out.push(rel);
  }
  return out.sort();
}

test('红队 · 全仓 loc 零 FAIL 零 WARN（全部 <=650 行）且隔离目录打包 14 文件 + latest.json 零开源卫生违规', { timeout: 120_000 }, (t) => {
  const locScript = path.join(repoRoot, 'scripts', 'loc.ts');
  const locSrc = fs.readFileSync(locScript, 'utf8');
  assert.match(locSrc, /export const WARN_FILE_LINES = 650;/);
  assert.match(locSrc, /export const MAX_FILE_LINES = 800;/);
  const loc = spawnSync(process.execPath, [locScript], { cwd: repoRoot, encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(loc.status, 0, loc.stderr);
  assert.doesNotMatch(`${loc.stdout}${loc.stderr}`, /\[loc\] (FAIL|WARN)/, '全仓必须零 FAIL 零 WARN');
  const rows = loc.stdout.split(/\r?\n/).filter((line) => /^\d+\t/.test(line)).map((line) => { const [n, fp] = line.split('\t'); return { lines: Number(n), fp: String(fp ?? '').replaceAll('\\', '/') }; });
  assert.ok(rows.length >= 50, `src/**/*.ts 数量异常：${rows.length}`);
  for (const row of rows) {
    assert.match(row.fp, /^src\/.*\.ts$/, row.fp);
    assert.ok(row.lines <= 650, `${row.fp} ${row.lines} 行超过 650 黄线`);
  }

  // 打包到隔离目录：14 个交付文件 + 远端更新载荷 latest.json。
  assert.equal(PLUGIN_FILES.length, 14);
  assert.equal((PLUGIN_FILES as readonly string[]).includes('latest.json'), false, 'latest.json 绝不能进入 PLUGIN_FILES');
  const dest = tmpDir('hufu-redteam-pkg-');
  t.after(() => rmQuiet(dest));
  const out = execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'install-plugin.ts'), '--dest', dest], { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  assert.match(out, /14\/14 files verified/);
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string; dependencies?: Record<string, string> };
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8')) as { version: string };
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8')) as { version: string; packages: Record<string, { version?: string }> };
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json 必须是严格三段纯数字语义版本（禁 v 前缀）');
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0, '严禁引入任何运行时 dependencies');
  assert.equal(pkg.version, manifest.version, 'package.json 与 plugin.json 版本必须一致');
  assert.equal(lock.version, pkg.version, 'package-lock 根版本必须同步');
  assert.equal(lock.packages['']?.version, pkg.version, 'package-lock packages[""] 版本必须同步');
  for (const docRel of ['CHANGELOG.md', 'docs/ROADMAP.md', 'README.md', 'README.en.md', 'rules/AGENTS.md']) {
    const hit = findLeak(fs.readFileSync(path.join(repoRoot, docRel), 'utf8'));
    assert.equal(hit, null, hit ? `${docRel} 违反开源卫生规则 ${hit.rule}` : '');
  }
  fs.writeFileSync(path.join(dest, 'latest.json'), `${JSON.stringify({ schema_version: 1, version: pkg.version, published_at: new Date().toISOString() }, null, 2)}\n`, 'utf8');
  const packaged = walkFiles(dest);
  assert.equal(packaged.length, 15, `打包目录必须恰好 14 交付文件 + latest.json：${packaged.join(', ')}`);
  assert.ok(packaged.includes('latest.json'));
  for (const rel of PLUGIN_FILES) assert.ok(packaged.includes(rel), `缺少交付文件 ${rel}`);
  for (const rel of packaged) {
    if (rel.endsWith('.png')) continue; // 二进制资产不做文本扫描
    const hit = findLeak(fs.readFileSync(path.join(dest, rel), 'utf8'));
    assert.equal(hit, null, hit ? `${rel} 违反开源卫生规则 ${hit.rule}` : '');
  }
});
