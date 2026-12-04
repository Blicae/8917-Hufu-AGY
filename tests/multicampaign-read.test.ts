import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runAutopilot } from '../src/autopilot.ts';
import { CampaignStore } from '../src/campaign-store.ts';
import { completeSignals, readStateSignals, type BoardFacts } from '../src/hooks-notify.ts';
import { docPreviewRel, planDocGateOf, readDocPreview } from '../src/mcp-bulletin.ts';
import { openCtx, snapshot, writeStateMd } from '../src/mcp-snapshot.ts';
import { guidance } from '../src/review-prompt.ts';
import { HufuStore } from '../src/store.ts';
import { reviewGroupInflight } from '../src/sync-dispatch.ts';
import type { TicketRecord } from '../src/types.ts';
import { detectWatchEvents, readWatchSnapshot, wakeTag } from '../src/watch.ts';

const BASE = 'a'.repeat(40), SHA = (n: number) => String(n % 10).repeat(40);
const git = (cwd: string, args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true }).trim();

function ticket(overrides: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 'T-1', title: '测试票据', state: 'queued', revision: 1, host: 'local', worktree: '/test/worktree',
    branch: 'test/domain', target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: SHA(1),
    author_family: 'alpha', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: '2026-12-02T03:00:00.000Z', ...overrides,
  };
}
function isolate(t: { after: (fn: () => void) => void }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-multicamp-')));
  const env = { HUFU_DB_PATH: path.join(dir, 'hufu.sqlite'), HUFU_USER_CONFIG: path.join(dir, 'absent-user.json') };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const c = openCtx(dir, 'test');
  t.after(() => { c.stale = true; c.store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { c, dir, cs: new CampaignStore(c.store, { mainRoot: dir }) };
}

test('多战役快照：campaigns[] 按 CampaignView 输出全量计数，done 200 条窗口截断不影响分母', (t) => {
  const { c, cs } = isolate(t);
  const aIds = Array.from({ length: 205 }, (_, i) => `A-${i}`);
  for (const id of aIds) c.store.putTicket(ticket({ id, state: 'merged', branch: `a/${id}`, wave: 1, updated_at: '2026-12-01T00:00:00.000Z' }));
  // 战役 A 还留一张在途票：换战役后它必须继续留在画布上。
  c.store.putTicket(ticket({ id: 'A-LIVE', state: 'running', branch: 'a/live', wave: 2, updated_at: '2026-12-03T01:00:00.000Z' }));
  c.store.putTicket(ticket({ id: 'B-1', state: 'running', branch: 'b/1', wave: 1, updated_at: '2026-12-03T02:00:00.000Z' }));
  c.store.putTicket(ticket({ id: 'B-2', state: 'queued', branch: 'b/2', wave: 2, updated_at: '2026-12-03T03:00:00.000Z' }));
  cs.upsertCampaign({ id: 'camp-a', plan: { goal: '战役 A', ticket_ids: [...aIds, 'A-LIVE'] } });
  cs.upsertCampaign({ id: 'camp-b', plan: { goal: '战役 B', ticket_ids: ['B-1', 'B-2'] } });
  const s = snapshot(c);
  const a = s.campaigns.find((x) => x.id === 'camp-a')!, b = s.campaigns.find((x) => x.id === 'camp-b')!;
  assert.deepEqual([a.status, a.total, a.merged, a.active], ['active', 206, 205, 1]);
  assert.deepEqual([b.status, b.total, b.merged, b.active], ['active', 2, 0, 1]);
  assert.equal(s.plan?.campaign_id, 'camp-b', '向后兼容的 plan 仍指向主活跃战役');
  // 分母来自全量成员计数，不受 done/history_done 的 200 条显示窗口影响。
  assert.equal(s.history_done.length, 200);
  assert.equal(s.campaign_waves.find((w) => w.campaign_id === 'camp-a' && w.wave === 1)?.total, 205);
  assert.deepEqual(s.campaign_waves.filter((w) => w.campaign_id === 'camp-b').map((w) => [w.wave, w.merged, w.total]), [[1, 0, 1], [2, 0, 1]]);
  // 在途孤儿票不因换战役而从画布消失，且每个票行都带 campaign_id。
  assert.equal(s.flying.find((x) => x.id === 'A-LIVE')?.campaign_id, 'camp-a');
  assert.ok(s.tracks.some((x) => x.active_id === 'A-LIVE' && x.campaign_id === 'camp-a'));
  assert.equal(s.flying.find((x) => x.id === 'B-1')?.campaign_id, 'camp-b');
  assert.ok(s.history_done.every((x) => x.campaign_id === 'camp-a'));
  assert.ok(s.tracks.every((x) => typeof x.campaign_id === 'string'));
});

test('多活跃战役的 STATE.md 与 signals.json 按战役隔离波次键与失败作用域', (t) => {
  const { c, cs, dir } = isolate(t);
  c.store.putTicket(ticket({ id: 'A-1', state: 'merged', branch: 'a/1', wave: 1 }));
  c.store.putTicket(ticket({ id: 'A-2', state: 'merged', branch: 'a/2', wave: 1 }));
  c.store.putTicket(ticket({ id: 'A-FAIL', state: 'failed', branch: 'a/fail', wave: 2 }));
  // 划入战役 A 却不在其名单里的失败票：按战役名单隔离后不算 A 的账。
  c.store.putTicket(ticket({ id: 'A-ORPHAN', state: 'failed', branch: 'a/orphan', wave: 2, campaign_id: 'camp-a' }));
  c.store.putTicket(ticket({ id: 'B-1', state: 'running', branch: 'b/1', wave: 1 }));
  c.store.putTicket(ticket({ id: 'B-2', state: 'queued', branch: 'b/2', wave: 1 }));
  cs.upsertCampaign({ id: 'camp-a', plan: { goal: '战役 A', ticket_ids: ['A-1', 'A-2', 'A-FAIL'] } });
  cs.upsertCampaign({ id: 'camp-b', plan: { goal: '战役 B' } });
  for (const id of ['B-1', 'B-2']) c.store.saveTicket({ ...c.store.getTicket(id)!, campaign_id: 'camp-b' });
  writeStateMd(c);
  const md = fs.readFileSync(path.join(dir, '.hufu', 'STATE.md'), 'utf8');
  const facts = JSON.parse(fs.readFileSync(path.join(dir, '.hufu', 'signals.json'), 'utf8')) as BoardFacts;
  // 两场 W1 各算各的：A 的 W1 收口是里程碑，B 的 W1 未收口不冒充。
  assert.match(md, /^- 战役 camp-a: .*波次: W1:2\/2 W2:0\/2$/m);
  assert.match(md, /^- 战役 camp-b: .*波次: W1:0\/2$/m);
  assert.deepEqual(facts.waves, [[1, 2, 2, 'camp-a'], [2, 0, 2, 'camp-a'], [1, 0, 2, 'camp-b']]);
  const signals = completeSignals({ buf: Buffer.from(JSON.stringify(facts)), size: Buffer.byteLength(JSON.stringify(facts)) }, readStateSignals(md), facts.v);
  assert.deepEqual(signals.milestones, ['wave:camp-a:W1'], 'A 的 W1 收口是里程碑，B 未收口的 W1 既不冒充也不压制');
  // 战役 A 的失败票不被主活跃战役 B 的名单静音；不在 A 名单里的孤儿失败票也不算 A 的账。
  assert.deepEqual(facts.failed, ['A-FAIL']);
});

test('STATE 正文与完整信号同一作用域：已归档战役的波次与失败都不进 signals，名单外孤儿失败票两边都不算', (t) => {
  const { c, cs, dir } = isolate(t);
  c.store.putTicket(ticket({ id: 'A-1', state: 'running', branch: 'a/1', wave: 1 }));
  c.store.putTicket(ticket({ id: 'A-FAIL', state: 'failed', branch: 'a/fail', wave: 1 }));
  c.store.putTicket(ticket({ id: 'A-ORPHAN', state: 'failed', branch: 'a/orphan', wave: 1 }));
  c.store.putTicket(ticket({ id: 'B-1', state: 'running', branch: 'b/1', wave: 1 }));
  c.store.putTicket(ticket({ id: 'C-1', state: 'merged', branch: 'c/1', wave: 1 }));
  c.store.putTicket(ticket({ id: 'C-FAIL', state: 'failed', branch: 'c/fail', wave: 1 }));
  cs.upsertCampaign({ id: 'camp-a', plan: { goal: '战役 A', ticket_ids: ['A-1', 'A-FAIL'] } });
  cs.upsertCampaign({ id: 'camp-c', plan: { goal: '战役 C', ticket_ids: ['C-1', 'C-FAIL'] } });
  cs.upsertCampaign({ id: 'camp-b', plan: { goal: '战役 B' } });
  cs.setCampaignStatus('camp-c', 'archived');
  c.store.saveTicket({ ...c.store.getTicket('A-ORPHAN')!, campaign_id: 'camp-a' });
  c.store.saveTicket({ ...c.store.getTicket('B-1')!, campaign_id: 'camp-b' });
  writeStateMd(c);
  const md = fs.readFileSync(path.join(dir, '.hufu', 'STATE.md'), 'utf8');
  const facts = JSON.parse(fs.readFileSync(path.join(dir, '.hufu', 'signals.json'), 'utf8')) as BoardFacts;
  assert.deepEqual(facts.waves.filter((w) => w[3] === 'camp-c'), [], '已归档战役的波次不进 signals');
  assert.deepEqual(facts.failed, ['A-FAIL'], '归档战役与名单外孤儿失败票都不算活跃战役的账');
  assert.match(md, /\[failed\] A-FAIL/);
  assert.doesNotMatch(md, /\[failed\] (A-ORPHAN|C-FAIL)/, '正文失败行与完整信号同一作用域');
  const raw = JSON.stringify(facts);
  assert.deepEqual(completeSignals({ buf: Buffer.from(raw), size: Buffer.byteLength(raw) }, readStateSignals(md), facts.v).failures, ['failed:A-FAIL'], '回退文本与完整信号对同一快照报同一批失败项');
});

test('计划书预览走真实入口：两参 readDocPreview(cwd, rel) 自查登记闸门，空 doc_path 与未登记一律拒绝', (t) => {
  const { c, cs, dir } = isolate(t);
  const docPath = (id: string) => path.join(dir, '.hufu', 'plans', `${id}.md`);
  const register = (id: string, goal: string, doc: string | null = docPath(id)) => cs.upsertCampaign({ id, plan: { goal }, doc_path: doc });
  register('camp-a', '战役 A');
  cs.writePlanDoc('camp-a', '# 战役 A 计划书\n凭据 AKIAIOSFODNN7EXAMPLE\n');
  register('camp-empty', '无文件');
  register('camp-big', '超预览上限');
  cs.writePlanDoc('camp-big', 'x'.repeat(20 * 1024));
  register('camp-null', '未登记落点', null);
  assert.equal(docPreviewRel('plan', 'camp-a'), '.hufu/plans/camp-a.md');
  // 真实入口形态（面板 hufu_ui_doc_preview 就是这么调的）：不传闸门也必须过登记校验。
  const ok = readDocPreview(dir, docPreviewRel('plan', 'camp-a'));
  assert.equal(ok.truncated, false);
  assert.match(ok.text, /# 战役 A 计划书/);
  assert.doesNotMatch(ok.text, /AKIAIOSFODNN7EXAMPLE/, '预览必须脱敏');
  assert.deepEqual(readDocPreview(dir, docPreviewRel('plan', 'camp-a'), planDocGateOf(c.store.db, dir)).text, ok.text, '显式闸门与真实入口同结论');
  const big = readDocPreview(dir, docPreviewRel('plan', 'camp-big'));
  assert.deepEqual([big.truncated, big.bytes, big.text.length], [true, 20 * 1024, 16384]);
  // 空 doc_path / 未登记 / 登记但文件不存在 / 落点越界：一律 missing_doc，绝不回落主活跃战役的计划书。
  assert.throws(() => readDocPreview(dir, docPreviewRel('plan', 'camp-null')), /missing_doc/);
  assert.throws(() => readDocPreview(dir, docPreviewRel('plan', 'camp-null'), planDocGateOf(c.store.db, dir)), /missing_doc/);
  assert.throws(() => readDocPreview(dir, docPreviewRel('plan', 'camp-ghost')), /missing_doc/);
  assert.throws(() => readDocPreview(dir, docPreviewRel('plan', 'camp-empty')), /missing_doc/);
  register('camp-out', '越界', path.join(dir, 'elsewhere.md'));
  assert.throws(() => readDocPreview(dir, docPreviewRel('plan', 'camp-out')), /missing_doc/);
  // 非法标识与路径穿越。
  assert.throws(() => docPreviewRel('plan', '../../etc/passwd'), /unsafe_path/);
  assert.throws(() => docPreviewRel('plan', 'a/b'), /unsafe_path/);
  assert.throws(() => docPreviewRel('plan', 'CON'), /invalid_owner/);
  assert.throws(() => docPreviewRel('plan', ''), /invalid_owner/);
  assert.throws(() => docPreviewRel('plan', 42), /invalid_owner/);
  assert.throws(() => readDocPreview(dir, '.hufu/plans/../../../evil.md'), /unsafe_path/);
  // 从 linked worktree 调两参预览入口也能找到实际主工作树并校验通过。
  const wtLink = path.join(os.tmpdir(), `wt-preview-${path.basename(dir)}`);
  t.after(() => fs.rmSync(wtLink, { recursive: true, force: true }));
  git(dir, ['init', '-q']); git(dir, ['config', 'user.email', 'p@example.com']); git(dir, ['config', 'user.name', 'p']);
  fs.writeFileSync(path.join(dir, 'base.txt'), 'ok\n'); git(dir, ['add', 'base.txt']); git(dir, ['commit', '-m', 'init']);
  git(dir, ['worktree', 'add', '-b', 'wt/preview', wtLink]);
  assert.equal(readDocPreview(wtLink, docPreviewRel('plan', 'camp-a')).text, ok.text, 'linked worktree 两参入口必须落回实际主工作树读登记计划书');
  git(dir, ['worktree', 'remove', '--force', wtLink]);
});

test('watch 范围按票实际归属补齐：计划不带名单的战役不退化读全仓，别的战役的卡不提前唤醒，唤醒标签带战役 id', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-watch-camp-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'hufu.sqlite'), db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE tickets (id TEXT PRIMARY KEY, state TEXT NOT NULL, wave INTEGER NOT NULL DEFAULT 1, campaign_id TEXT);
    CREATE TABLE cards (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, title TEXT NOT NULL, decision TEXT);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE campaigns (id TEXT PRIMARY KEY, status TEXT NOT NULL, plan_json TEXT NOT NULL, doc_path TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  const ins = db.prepare('INSERT INTO tickets(id, state, wave, campaign_id) VALUES (?, ?, ?, ?)');
  ins.run('A-1', 'running', 1, 'camp-a'); ins.run('A-2', 'running', 1, 'camp-a'); ins.run('B-1', 'running', 1, 'camp-b'); ins.run('OLD', 'failed', 1, null);
  const camp = db.prepare('INSERT INTO campaigns(id, status, plan_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'), stamp = '2026-12-01T00:00:00.000Z';
  camp.run('camp-a', 'active', JSON.stringify({ goal: 'A', ticket_ids: ['A-1'] }), stamp, stamp);
  // B 的名单误引用了实际归属 A 的票 A-1：watch 必须按票的实际 campaign_id 归组，绝不把 A 的卡算进 B。
  camp.run('camp-b', 'active', JSON.stringify({ goal: 'B', ticket_ids: ['A-1'] }), stamp, stamp);
  db.prepare('INSERT INTO cards(id, ticket_id, title, decision) VALUES (?, ?, ?, NULL)').run('C-A', 'A-1', 'A 的待裁决卡');
  db.prepare('INSERT INTO cards(id, ticket_id, title, decision) VALUES (?, ?, ?, NULL)').run('C-B', 'B-1', 'B 的待裁决卡');
  db.close();
  const all = readWatchSnapshot(dbPath)!, onlyB = readWatchSnapshot(dbPath, 'camp-b')!, onlyA = readWatchSnapshot(dbPath, 'camp-a')!;
  assert.deepEqual([...all.tickets.keys()].sort(), ['A-1', 'A-2', 'B-1'], '票上实际归属也算范围，历史票不进');
  assert.equal(all.campaignOf.get('A-1'), 'camp-a', '默认多战役监视中已有归属的票不得被另一场名单改写归属');
  assert.deepEqual([...onlyB.tickets.keys()], ['B-1'], '--campaign 跟的是实际归属票，不被别的战役名单拉走也不退化成全仓');
  assert.deepEqual([...onlyA.tickets.keys()].sort(), ['A-1', 'A-2'], '名单只写了一张也不漏掉同战役的票');
  assert.deepEqual([...onlyA.openCards], ['C-A'], '别的战役的待裁决卡不会把本场值守提前唤醒');
  assert.deepEqual([...onlyB.openCards], ['C-B'], 'B 名单误引 A 的票时，A 的待裁决卡不得把 B 提前唤醒');

  // 空范围活跃战役回归：默认监视下活跃战役 A 尚无自有票、仅误引非活跃战役 B 的票时，不得退化读全仓，也不得被旧票或 B 的待裁决卡唤醒。
  const emptyDbPath = path.join(dir, 'empty-active.sqlite'), edb = new DatabaseSync(emptyDbPath);
  edb.exec(`CREATE TABLE tickets (id TEXT PRIMARY KEY, state TEXT NOT NULL, wave INTEGER NOT NULL DEFAULT 1, campaign_id TEXT);
    CREATE TABLE cards (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, title TEXT NOT NULL, decision TEXT);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE campaigns (id TEXT PRIMARY KEY, status TEXT NOT NULL, plan_json TEXT NOT NULL, doc_path TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  edb.prepare('INSERT INTO tickets(id, state, wave, campaign_id) VALUES (?, ?, ?, ?)').run('B-ARCH', 'waiting_human', 1, 'camp-b');
  edb.prepare('INSERT INTO tickets(id, state, wave, campaign_id) VALUES (?, ?, ?, ?)').run('OLD-CARD', 'waiting_human', 1, null);
  edb.prepare('INSERT INTO campaigns(id, status, plan_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('camp-a', 'active', JSON.stringify({ goal: 'A', ticket_ids: ['B-ARCH'] }), stamp, stamp);
  edb.prepare('INSERT INTO campaigns(id, status, plan_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('camp-b', 'archived', JSON.stringify({ goal: 'B', ticket_ids: ['B-ARCH'] }), stamp, stamp);
  edb.prepare('INSERT INTO cards(id, ticket_id, title, decision) VALUES (?, ?, ?, NULL)').run('C-ARCH', 'B-ARCH', '归档战役的卡');
  edb.prepare('INSERT INTO cards(id, ticket_id, title, decision) VALUES (?, ?, ?, NULL)').run('C-OLD', 'OLD-CARD', '历史孤儿票的卡');
  edb.close();
  const emptyDefault = readWatchSnapshot(emptyDbPath)!;
  assert.equal(emptyDefault.scoped, true, '存在活跃战役时即便空范围也不得退化回全仓');
  assert.deepEqual([...emptyDefault.tickets.keys()], [], '归档战役与旧票均不得进入默认活跃监视范围');
  assert.deepEqual([...emptyDefault.openCards], [], '归档战役与旧票的待裁决卡均不得提前唤醒默认监视');
  const writer = new DatabaseSync(dbPath);
  writer.prepare('UPDATE tickets SET state=? WHERE id IN (?, ?)').run('merged', 'A-1', 'A-2');
  writer.close();
  const events = detectWatchEvents(all, readWatchSnapshot(dbPath)!, { alertStates: new Set(['failed']), finalStates: true });
  assert.deepEqual(events.filter((e) => e.type === 'wave_done'), [{ type: 'wave_done', wave: 1, total: 2, campaign: 'camp-a' }]);
  assert.equal(wakeTag({ type: 'wave_done', wave: 1, total: 2, campaign: 'camp-a' }), 'wave_done:camp-a:W1', '默认里程碑输出必须能区分两场 W1');
  assert.equal(wakeTag({ type: 'campaign_done', total: 2, campaign: 'camp-a' }), 'campaign_done:camp-a:2');
  assert.equal(wakeTag({ type: 'wave_done', wave: 1, total: 2 }), 'wave_done:W1', '单战役逐字节不变');
});

test('同名 review_group 跨战役不互锁：同组在飞判定按 (campaign_id, review_group) 隔离', (t) => {
  const { c, cs } = isolate(t);
  c.engine.workflow = { ...c.engine.workflow, review_group_mode: 'serial' };
  for (const [id, state] of [['A-1', 'running'], ['A-2', 'running'], ['B-1', 'running']] as const) {
    c.store.putTicket(ticket({ id, state, branch: `${id.toLowerCase()}`, review_group: 'shared' }));
  }
  cs.upsertCampaign({ id: 'camp-a', plan: { goal: '战役 A', ticket_ids: ['A-1', 'A-2'] } });
  cs.upsertCampaign({ id: 'camp-b', plan: { goal: '战役 B', ticket_ids: ['B-1'] } });
  const open = new Set<string>();
  assert.equal(reviewGroupInflight(c, c.store.getTicket('B-1')!, open), false, '另一场战役的同名分组不阻塞本票');
  assert.equal(reviewGroupInflight(c, c.store.getTicket('A-1')!, open), true, '同战役同组仍在编码则串审');
  // 归属缺失的票与已划入战役的票不共享分组作用域。
  c.store.putTicket(ticket({ id: 'LOOSE', state: 'running', branch: 'loose', review_group: 'shared' }));
  assert.equal(reviewGroupInflight(c, c.store.getTicket('LOOSE')!, open), false);
});

test('审查波次规则按票所属战役读取：已登记但未配规则的战役不会收到另一场战役的规则', (t) => {
  const { c, cs } = isolate(t);
  c.engine.workflow = { ...c.engine.workflow, review_mode: 'standard', enabled_skills: [], extra_instructions: [] };
  c.store.putTicket(ticket({ id: 'A-1', state: 'reviewing', branch: 'a/1', wave: 1 }));
  c.store.putTicket(ticket({ id: 'B-1', state: 'reviewing', branch: 'b/1', wave: 1 }));
  cs.upsertCampaign({ id: 'camp-a', plan: { goal: '战役 A', ticket_ids: ['A-1'] } });
  cs.upsertCampaign({ id: 'camp-b', plan: { goal: '战役 B', ticket_ids: ['B-1'], wave_slots: { '1': { label: 'W1', rules: ['B 的专属规则'] } } } });
  const host = { maxReview: c.engine.maxReview, workflow: c.engine.workflow, store: c.store };
  assert.doesNotMatch(guidance(host, c.store.getTicket('A-1')!, 'review'), /B 的专属规则/, '已登记但未配规则的战役不得注入别场规则');
  assert.match(guidance(host, c.store.getTicket('B-1')!, 'review'), /B 的专属规则/);
  // 只有票无归属（或查无所属战役记录）时才降级主活跃战役。
  c.store.putTicket(ticket({ id: 'LOOSE', state: 'reviewing', branch: 'loose', wave: 1 }));
  assert.match(guidance(host, c.store.getTicket('LOOSE')!, 'review'), /B 的专属规则/, '无归属票降级主活跃战役');
});

/** 真实执行路径用的最小可信仓：main 工作树 + 只读看板忽略目录 + 受信用户配置（含可信终验命令）。 */
function autopilotRepo(t: { after: (fn: () => void) => void }, tag: string): { root: string; repo: string; marker: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `hufu-${tag}-`)));
  const repo = path.join(root, 'repo'), userCfg = path.join(root, 'user.json'), marker = path.join(root, 'verified.txt');
  const prev = { db: process.env.HUFU_DB_PATH, user: process.env.HUFU_USER_CONFIG };
  delete process.env.HUFU_DB_PATH; process.env.HUFU_USER_CONFIG = userCfg;
  t.after(() => {
    if (prev.db === undefined) delete process.env.HUFU_DB_PATH; else process.env.HUFU_DB_PATH = prev.db;
    if (prev.user === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prev.user;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'ap@example.com']); git(repo, ['config', 'user.name', 'ap']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, ['add', '.']); git(repo, ['commit', '-m', 'base']);
  fs.writeFileSync(userCfg, JSON.stringify({
    schema_version: 1, trusted_workspaces: [repo],
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { families: { reviewer: 'claude' } },
    workflow: { review_mode: 'single', auto_merge: true, final_verify_commands: [[process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok')`]] },
  }));
  return { root, repo, marker };
}

test('autopilot 组收口即终验：A 全合入后立刻按目标分支终验，不等 B 的票把整轮拖到超时', { timeout: 240_000 }, async (t) => {
  const { root, repo, marker } = autopilotRepo(t, 'ap-closure');
  const baseSha = git(repo, ['rev-parse', 'HEAD']), wtA = path.join(root, 'wt-a');
  git(repo, ['worktree', 'add', '-b', 'feat/a', wtA]);
  fs.writeFileSync(path.join(wtA, 'a.txt'), 'a\n'); git(wtA, ['add', 'a.txt']); git(wtA, ['commit', '-m', 'a']);
  const headA = git(wtA, ['rev-parse', 'HEAD']);
  const c = openCtx(repo, ''), cs = new CampaignStore(c.store, { mainRoot: repo });
  try {
    c.store.putTicket(ticket({ id: 'T-A', state: 'ready_to_merge', worktree: wtA, branch: 'feat/a', base_sha: baseSha, head_sha: headA, reviewed_sha: headA, author_family: 'openai', hops: 1 }));
    c.store.insertDispatch({
      dispatch_id: 'D-A-REV', ticket_id: 'T-A', revision: 1, role: 'review', executor: 'reviewer', family: 'claude', host: 'local',
      state: 'pass', remote_handle: 'rh-a', exit_code: 0, error_code: null, retry_after_at: null,
      receipt_path: path.join(root, 'a.json'), created_at: c.store.now(), finished_at: c.store.now(), head_sha: headA,
    });
    c.store.audit('T-A', 'review_bound', 'single', 'D-A-REV', { head_sha: headA, merge_base: baseSha, review_mode: 'single', executors: ['reviewer'], round_handle: 'rh-a', target_branch: 'main', tracker_kind: 'local', project: '' });
    // B 的票一直在飞（无派发可收敛）：整轮必然超时，A 的终验不能因此被整轮跳过。
    c.store.putTicket(ticket({ id: 'T-B', state: 'running', worktree: path.join(root, 'wt-b'), branch: 'feat/b', head_sha: null, reviewed_sha: null }));
    cs.upsertCampaign({ id: 'camp-a', plan: { goal: 'A', ticket_ids: ['T-A'] } });
    cs.upsertCampaign({ id: 'camp-b', plan: { goal: 'B', ticket_ids: ['T-B'] } });
  } finally { c.stale = true; c.store.db.close(); }
  assert.equal(await runAutopilot(['--cwd', repo, '--all-campaigns', '--interval', '250', '--max-minutes', '1', '--notify-mode', 'quiet']), 2, 'B 的票把整轮拖到超时');
  assert.equal(fs.existsSync(marker), true, 'A 收口即终验：整轮超时也必须跑完 A 的终验');
  const check = new HufuStore(path.join(repo, '.git', 'hufu', 'hufu.sqlite'));
  try { assert.equal(check.getTicket('T-A')?.state, 'merged'); } finally { check.db.close(); }
});

test('autopilot 终验按该组目标分支核验：主工作树在 main 时，已合入 release/* 的组在临时只读检出上终验', { timeout: 180_000 }, async (t) => {
  const { root, repo, marker } = autopilotRepo(t, 'ap-branch');
  const baseSha = git(repo, ['rev-parse', 'HEAD']), wtR = path.join(root, 'wt-r'), wtRel = path.join(root, 'wt-rel');
  git(repo, ['branch', 'release/1.0']);
  git(repo, ['worktree', 'add', '-b', 'feat/r', wtR]);
  fs.writeFileSync(path.join(wtR, 'r.txt'), 'r\n'); git(wtR, ['add', 'r.txt']); git(wtR, ['commit', '-m', 'r']);
  const headR = git(wtR, ['rev-parse', 'HEAD']);
  // 早先把 feat/r 合进了 release/1.0，随后撤掉那个工作树并让主工作树处于 detached HEAD（模拟检出旧标签）。
  git(repo, ['worktree', 'add', wtRel, 'release/1.0']);
  git(wtRel, ['merge', '--no-ff', '-m', 'merge r', 'feat/r']);
  git(repo, ['worktree', 'remove', wtRel]);
  git(repo, ['checkout', '--detach', baseSha]);
  const c = openCtx(repo, ''), cs = new CampaignStore(c.store, { mainRoot: repo });
  try {
    c.store.putTicket(ticket({ id: 'T-R', state: 'ready_to_merge', worktree: wtR, branch: 'feat/r', target_branch: 'release/1.0', base_sha: baseSha, head_sha: headR, reviewed_sha: headR, author_family: 'openai' }));
    cs.upsertCampaign({ id: 'camp-r', plan: { goal: 'R', ticket_ids: ['T-R'] } });
  } finally { c.stale = true; c.store.db.close(); }
  assert.equal(await runAutopilot(['--cwd', repo, '--campaign', 'camp-r', '--interval', '250', '--max-minutes', '1', '--notify-mode', 'quiet']), 0, '按该组目标分支核验通过，不得误报 target_head_missing_merged_commits');
  assert.equal(fs.existsSync(marker), true, '终验命令必须在该组目标分支的检出上执行');
  const trees = git(repo, ['worktree', 'list', '--porcelain']).split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => path.basename(l.slice(9).trim())).sort();
  assert.deepEqual(trees, ['repo', 'wt-r'], '临时检出必须清理干净');
});
