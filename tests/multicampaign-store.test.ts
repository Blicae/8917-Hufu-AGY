import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CampaignStore, isValidCampaignId } from '../src/campaign-store.ts';
import { HufuStore } from '../src/store.ts';
import type { TicketRecord } from '../src/types.ts';

const BASE = '1'.repeat(40);

function tmp(): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-camp-')));
}
function ticket(p: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 't1', title: 't', state: 'queued', revision: 1, host: 'local', worktree: '/wt/a', branch: 'feat',
    target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: null, author_family: 'coder-a',
    mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]',
    updated_at: '2026-01-01T00:00:00.000Z', ...p,
  };
}
function boot(dir = tmp()): { dir: string; store: HufuStore; cs: CampaignStore; mainRoot: string } {
  const mainRoot = path.join(dir, 'main');
  fs.mkdirSync(mainRoot, { recursive: true });
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  return { dir, store, cs: new CampaignStore(store, { mainRoot }), mainRoot };
}
/** 只建 v1 骨架：老 tickets 表 + 可选 meta['campaign_plan'] 原文。 */
function rawV1(dbPath: string, opts: { tickets?: string[]; plan?: string } = {}): void {
  const raw = new DatabaseSync(dbPath);
  raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO meta(key,value) VALUES ('schema_version','1');
CREATE TABLE tickets (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, host TEXT NOT NULL, worktree TEXT NOT NULL, branch TEXT NOT NULL, target_branch TEXT NOT NULL, base_sha TEXT NOT NULL, head_sha TEXT, reviewed_sha TEXT, author_family TEXT, mr_iid INTEGER, mr_url TEXT, start_fails INTEGER NOT NULL, review_fails INTEGER NOT NULL, hops INTEGER NOT NULL, pending_input_json TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  const ins = raw.prepare(`INSERT INTO tickets(id,title,state,revision,host,worktree,branch,target_branch,base_sha,head_sha,reviewed_sha,author_family,mr_iid,mr_url,start_fails,review_fails,hops,pending_input_json,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const id of opts.tickets ?? []) ins.run(id, 'legacy', 'queued', 1, 'local', `/wt/${id}`, 'feat', 'main', BASE, null, null, 'coder-b', null, null, 0, 0, 0, '[]', '2026-01-01T00:00:00.000Z');
  if (opts.plan !== undefined) raw.prepare(`INSERT INTO meta(key,value) VALUES('campaign_plan',?)`).run(opts.plan);
  raw.close();
}
const metaValue = (store: HufuStore, key: string): string | undefined => (store.db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined)?.value;
const campaignRows = (store: HufuStore): Array<Record<string, unknown>> => store.db.prepare(`SELECT * FROM campaigns ORDER BY id`).all() as Array<Record<string, unknown>>;
/** node:sqlite 行是 null 原型对象，deepEqual 前收成普通对象。 */
const ticketCampaigns = (store: HufuStore): Array<{ id: string; campaign_id: string | null }> => (store.db.prepare(`SELECT id, campaign_id FROM tickets ORDER BY id`).all() as Array<{ id: string; campaign_id: string | null }>).map((row) => ({ id: row.id, campaign_id: row.campaign_id }));

test('v1 老库热升级：建 campaigns 表与 tickets.campaign_id，schema_version 仍为 5，只回填显式名单交集', () => {
  const dir = tmp(), dbPath = path.join(dir, 'hufu.sqlite');
  rawV1(dbPath, { tickets: ['T-A', 'T-B'], plan: JSON.stringify({ campaign_id: 'camp-v1', goal: 'legacy goal', ticket_ids: ['T-A', 'T-GONE'] }) });
  const store = new HufuStore(dbPath);
  try {
    assert.equal(store.getMetaJson<number>('schema_version'), 5);
    const cols = new Set((store.db.prepare(`PRAGMA table_info(tickets)`).all() as Array<{ name: string }>).map((c) => c.name));
    assert.equal(cols.has('campaign_id'), true);
    assert.deepEqual(ticketCampaigns(store), [{ id: 'T-A', campaign_id: 'camp-v1' }, { id: 'T-B', campaign_id: null }]);
    const rows = campaignRows(store);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.id, 'camp-v1');
    assert.equal(rows[0]!.status, 'active');
    assert.equal(rows[0]!.doc_path, null);
    assert.equal((JSON.parse(String(rows[0]!.plan_json)) as { goal: string }).goal, 'legacy goal');
    assert.equal(metaValue(store, 'active_campaign_id'), 'camp-v1');
    assert.equal(metaValue(store, 'campaign_plan'), JSON.stringify({ campaign_id: 'camp-v1', goal: 'legacy goal', ticket_ids: ['T-A', 'T-GONE'] }), '旧槽原样保留');
  } finally { store.db.close(); }
});

test('v5 老库（无 campaigns 表与 campaign_id 列）只迁移一次，重复开库幂等', () => {
  const dir = tmp(), dbPath = path.join(dir, 'hufu.sqlite');
  const first = new HufuStore(dbPath);
  first.putTicket(ticket({ id: 'T-KEEP' }));
  first.putTicket(ticket({ id: 'T-OTHER', worktree: '/wt/other' }));
  first.db.close();
  const raw = new DatabaseSync(dbPath);
  raw.exec('DROP TABLE campaigns; ALTER TABLE tickets DROP COLUMN campaign_id;');
  const plan = JSON.stringify({ goal: 'v5 plan', ticket_ids: ['T-KEEP'] });
  raw.prepare(`INSERT INTO meta(key,value) VALUES('campaign_plan',?)`).run(plan);
  raw.close();
  for (let i = 0; i < 2; i += 1) {
    const store = new HufuStore(dbPath);
    try {
      assert.equal(store.getMetaJson<number>('schema_version'), 5);
      assert.equal(campaignRows(store).length, 1, `open #${i}`);
      assert.deepEqual(ticketCampaigns(store), [{ id: 'T-KEEP', campaign_id: 'legacy' }, { id: 'T-OTHER', campaign_id: null }]);
      assert.equal(metaValue(store, 'campaign_plan'), plan);
    } finally { store.db.close(); }
  }
});

test('坏 JSON 与非对象 plan 跳过迁移且绝不清旧槽', () => {
  for (const plan of ['{not json', 'null', '[]', '"text"', '42']) {
    const dir = tmp(), dbPath = path.join(dir, 'hufu.sqlite');
    rawV1(dbPath, { tickets: ['T-A'], plan });
    const store = new HufuStore(dbPath);
    try {
      assert.equal(campaignRows(store).length, 0, plan);
      assert.equal(metaValue(store, 'campaign_plan'), plan, plan);
      assert.equal(metaValue(store, 'active_campaign_id'), undefined, plan);
      assert.deepEqual(ticketCampaigns(store), [{ id: 'T-A', campaign_id: null }]);
    } finally { store.db.close(); }
  }
});

test('缺 campaign_id 的旧 plan 落到稳定 legacy 标识；无名单或名单为空时不做任何回填', () => {
  const dir = tmp(), dbPath = path.join(dir, 'hufu.sqlite');
  rawV1(dbPath, { tickets: ['T-A', 'T-B'], plan: JSON.stringify({ goal: 'no id', ticket_ids: ['T-A'] }) });
  const store = new HufuStore(dbPath);
  try {
    assert.equal(campaignRows(store)[0]!.id, 'legacy');
    assert.equal((JSON.parse(String(campaignRows(store)[0]!.plan_json)) as { campaign_id?: string }).campaign_id, 'legacy');
    assert.deepEqual(ticketCampaigns(store), [{ id: 'T-A', campaign_id: 'legacy' }, { id: 'T-B', campaign_id: null }]);
  } finally { store.db.close(); }

  // 名单缺失/为空/全是非字符串：一票都不绑。名单里混进真实票 id 时仍按交集回填那一票。
  for (const [plan, bound] of [
    [{ goal: 'no list' }, null],
    [{ goal: 'empty list', ticket_ids: [] }, null],
    [{ goal: 'junk only', ticket_ids: [7, null, {}] }, null],
    [{ goal: 'junk plus real', ticket_ids: [7, null, 'T-A'] }, 'legacy'],
  ] as const) {
    const d = tmp(), p = path.join(d, 'hufu.sqlite');
    rawV1(p, { tickets: ['T-A'], plan: JSON.stringify(plan) });
    const s = new HufuStore(p);
    try {
      assert.equal(campaignRows(s).length, 1, plan.goal);
      assert.deepEqual(ticketCampaigns(s), [{ id: 'T-A', campaign_id: bound }], plan.goal);
    } finally { s.db.close(); }
  }
});

test('saveTicket 不冲丢 campaign_id：读改写、缺字段保留、显式 null 才清空', () => {
  const { store } = boot();
  try {
    store.putTicket(ticket({ id: 'T-C', campaign_id: 'camp-1' }));
    assert.equal(store.getTicket('T-C')!.campaign_id, 'camp-1');
    const t = store.getTicket('T-C')!;
    t.state = 'running'; t.revision = 2;
    store.saveTicket(t);
    assert.equal(store.getTicket('T-C')!.campaign_id, 'camp-1', '读改写保留');
    const bare = ticket({ id: 'T-C', state: 'reviewing', revision: 3 });
    assert.equal(bare.campaign_id, undefined);
    store.saveTicket(bare);
    assert.equal(store.getTicket('T-C')!.campaign_id, 'camp-1', '缺字段保留库内值');
    store.saveTicket({ ...bare, campaign_id: null });
    assert.equal(store.getTicket('T-C')!.campaign_id, null, '显式 null 才清空');
    assert.equal(store.upsertTicket(ticket({ id: 'T-D', worktree: '/wt/d', campaign_id: 'camp-2' })).campaign_id, 'camp-2');
    assert.equal((store.db.prepare(`SELECT campaign_id FROM tickets WHERE id='T-D'`).get() as { campaign_id: string }).campaign_id, 'camp-2');
    store.putTicket(ticket({ id: 'T-E', worktree: '/wt/e' }));
    assert.equal(store.getTicket('T-E')!.campaign_id, null);
    assert.equal(store.listTickets().find((x) => x.id === 'T-D')!.campaign_id, 'camp-2');
  } finally { store.db.close(); }
});

test('isValidCampaignId 拒绝 Windows 设备名、路径穿越、尾随点/空格与超长标识', () => {
  const bad: unknown[] = ['CON', 'con', 'PRN', 'prn', 'AUX', 'aux', 'NUL', 'nul', 'COM1', 'com9', 'LPT1', 'lpt9', 'CON.md', 'aux.x', 'lpt3.txt', '..', '../x', 'a/b', 'a\\b', 'x.', 'x ', ' x', 'a..b', 'a b', '', 'x'.repeat(49), null, 5, undefined, {}];
  for (const id of bad) assert.equal(isValidCampaignId(id), false, String(id));
  for (const id of ['camp-1', 'A_b.c', 'legacy', 'x', 'v1.2-rc_3', 'x'.repeat(48), '.hidden']) assert.equal(isValidCampaignId(id), true, id);
  const root = tmp();
  assert.equal(isValidCampaignId('camp-1', root), true);
  assert.equal(isValidCampaignId('../evil', root), false);
});

test('主工作树 .hufu/plans/<cid>.md 事务外原子读写，设备名/穿越/大小写碰撞一律拒绝', () => {
  const { store, cs } = boot();
  try {
    cs.upsertCampaign({ id: 'camp-1', plan: { goal: 'g1' } });
    const file = cs.writePlanDoc('camp-1', '# 计划书 v1\n');
    assert.equal(file, path.join(cs.mainRoot, '.hufu', 'plans', 'camp-1.md'));
    assert.equal(fs.readFileSync(file, 'utf8'), '# 计划书 v1\n');
    assert.equal(cs.readPlanDoc('camp-1'), '# 计划书 v1\n');
    cs.writePlanDoc('camp-1', '# 计划书 v2\n');
    assert.equal(cs.readPlanDoc('camp-1'), '# 计划书 v2\n', '覆盖写不残留旧内容');
    assert.deepEqual(fs.readdirSync(path.join(cs.mainRoot, '.hufu', 'plans')), ['camp-1.md'], '原子写不留临时文件');
    assert.equal(cs.readPlanDoc('camp-none'), null);
    for (const bad of ['CON', '../evil', 'a/b', 'x.']) assert.throws(() => cs.writePlanDoc(bad, 'x'), /campaign_id/, bad);
    assert.throws(() => store.tx(() => cs.writePlanDoc('camp-1', 'in-tx')), /outside a transaction/);
    assert.throws(() => store.tx(() => cs.readPlanDoc('camp-1')), /outside a transaction/);
    assert.equal(cs.readPlanDoc('camp-1'), '# 计划书 v2\n', '事务内被拒后文件未被改动');
    assert.throws(() => cs.upsertCampaign({ id: 'CAMP-1', plan: { goal: 'dup' } }), /collide/i);
    assert.throws(() => cs.writePlanDoc('Camp-1', 'x'), /collide/i);
  } finally { store.db.close(); }
});

test('多战役 CRUD、票归属、视图计数与过渡期镜像回写', () => {
  const { store, cs } = boot();
  try {
    for (const [id, state] of [['T-1', 'merged'], ['T-2', 'running'], ['T-3', 'queued'], ['T-4', 'failed']] as const) store.putTicket(ticket({ id, worktree: `/wt/${id}`, state }));
    const c1 = cs.upsertCampaign({ id: 'camp-1', plan: { goal: 'g1', ticket_ids: ['T-1', 'T-2'] } });
    assert.equal(c1.status, 'active');
    assert.equal(c1.plan.campaign_id, 'camp-1');
    assert.equal(cs.campaignIdOfTicket('T-1'), 'camp-1');
    assert.equal(cs.campaignIdOfTicket('T-4'), null);
    assert.equal(cs.campaignOfTicket('T-2')?.id, 'camp-1');
    assert.equal(cs.campaignOfTicket('T-4'), undefined);
    cs.upsertCampaign({ id: 'camp-2', plan: { goal: 'g2', ticket_ids: ['T-3', 'T-MISSING'] } });
    assert.equal(cs.listCampaigns().length, 2);
    assert.deepEqual(cs.activeCampaigns().map((c) => c.id).sort(), ['camp-1', 'camp-2']);
    const v1 = cs.view('camp-1')!;
    assert.equal(v1.total, 2);
    assert.equal(v1.merged, 1);
    assert.equal(v1.active, 1);
    assert.deepEqual(v1.ticket_counts, { merged: 1, running: 1 });
    assert.equal(cs.view('camp-2')!.total, 1);
    assert.equal(cs.listViews().length, 2);
    // 别的战役已占有的票不被静默抢走
    cs.upsertCampaign({ id: 'camp-3', plan: { goal: 'g3', ticket_ids: ['T-1'] } });
    assert.equal(cs.campaignIdOfTicket('T-1'), 'camp-1');
    // 主活跃战役（最近更新）回写只读镜像
    assert.equal(cs.getActiveCampaignId(), 'camp-3');
    assert.equal(store.getMetaJson<{ goal: string; campaign_id?: string }>('campaign_plan')?.campaign_id, 'camp-3');
    assert.equal(cs.getEffectiveCampaignPlan()?.goal, 'g3');
    assert.equal(cs.getEffectiveCampaignPlan('camp-1')?.goal, 'g1');
    cs.setCampaignStatus('camp-3', 'completed');
    assert.equal(cs.getCampaign('camp-3')?.status, 'completed');
    assert.equal(cs.getActiveCampaignId(), 'camp-2');
    assert.equal(store.getMetaJson<{ goal: string }>('campaign_plan')?.goal, 'g2');
    cs.setCampaignStatus('camp-2', 'archived');
    cs.setCampaignStatus('camp-1', 'archived');
    assert.equal(cs.getActiveCampaignId(), null, '无活跃战役时清掉活动指针');
    assert.notEqual(store.getMetaJson('campaign_plan'), null, '旧槽不清空，主干读路径不断线');
    assert.equal(cs.getEffectiveCampaignPlan()?.goal, 'g1', '无活跃战役时回落过渡期镜像');
    assert.equal(cs.getCampaign('nope'), undefined);
    assert.equal(cs.view('nope'), undefined);
    assert.equal(cs.setCampaignStatus('nope', 'archived'), undefined);
    assert.throws(() => cs.upsertCampaign({ id: 'bad id', plan: { goal: 'x' } }), /campaign_id/);
    assert.throws(() => cs.setCampaignStatus('camp-1', 'weird' as never), /status/);
  } finally { store.db.close(); }
});

test('过渡期旧入口对 campaign_plan 的确认更新与清空必须跨过渡期保留：不被迁移值复活，也不被镜像回写覆盖', () => {
  const dir = tmp(), dbPath = path.join(dir, 'hufu.sqlite'), mainRoot = path.join(dir, 'main');
  fs.mkdirSync(mainRoot, { recursive: true });
  rawV1(dbPath, { tickets: ['T-A'], plan: JSON.stringify({ campaign_id: 'camp-a', goal: 'A', ticket_ids: ['T-A'] }) });
  const open = () => { const store = new HufuStore(dbPath); return { store, cs: new CampaignStore(store, { mainRoot }) }; };

  let { store, cs } = open();
  try {
    assert.equal(cs.getEffectiveCampaignPlan()?.goal, 'A', '迁移后的初值');
    // 旧入口（mcp-submit.ts setCampaign）确认更新：只走 setMetaJson
    store.setMetaJson('campaign_plan', { campaign_id: 'camp-a', goal: 'B', ticket_ids: ['T-A'] });
    assert.equal(cs.getCampaign('camp-a')?.plan.goal, 'B', '确认更新必须同步进 campaigns');
    assert.equal(cs.getEffectiveCampaignPlan()?.goal, 'B');
    assert.equal(store.getMetaJson<{ goal: string }>('campaign_plan')?.goal, 'B', '镜像回写不得把迁移时的旧值写回旧槽');
    // 更"新"的其他活跃战役不得盖掉旧入口刚确认的更新
    cs.upsertCampaign({ id: 'camp-z', plan: { goal: 'Z' } });
    store.setMetaJson('campaign_plan', { campaign_id: 'camp-a', goal: 'B2' });
    assert.equal(cs.getEffectiveCampaignPlan()?.goal, 'B2', '旧入口确认的更新必须成为主活跃战役');
    assert.equal(store.getMetaJson<{ goal: string }>('campaign_plan')?.goal, 'B2');
  } finally { store.db.close(); }

  // 重复开库：迁移因表非空跳过，确认过的更新必须还在
  ({ store, cs } = open());
  try {
    assert.equal(cs.getEffectiveCampaignPlan()?.goal, 'B2', '重复开库不复活迁移时的旧值');
    assert.equal(store.getMetaJson<{ goal: string }>('campaign_plan')?.goal, 'B2');
    // 旧入口确认清空
    store.setMetaJson('campaign_plan', null);
    assert.equal(cs.getEffectiveCampaignPlan(), null, '清空后有效计划必须缺失');
    assert.equal(store.getMetaJson('campaign_plan'), null, '清空后旧槽不得被镜像回写复活');
    assert.equal(cs.getActiveCampaignId(), null);
    assert.equal(cs.getCampaign('camp-a')?.status, 'archived', '清空只归档被镜像的战役，不销毁历史');
    // 与战役无关的状态流转不得把已清空的旧值写回
    cs.setCampaignStatus('camp-z', 'completed');
    assert.equal(cs.getEffectiveCampaignPlan(), null);
    assert.equal(store.getMetaJson('campaign_plan'), null);
  } finally { store.db.close(); }

  ({ store, cs } = open());
  try {
    assert.equal(cs.getEffectiveCampaignPlan(), null, '清空跨开库保留');
    assert.equal(store.getMetaJson('campaign_plan'), null);
    // 清空后旧入口再写新计划：必须重新生效
    store.setMetaJson('campaign_plan', { goal: 'D' });
    assert.equal(cs.getEffectiveCampaignPlan()?.goal, 'D');
    assert.equal(store.getMetaJson<{ goal: string }>('campaign_plan')?.goal, 'D');
    assert.equal(cs.getCampaign('legacy')?.plan.goal, 'D');
  } finally { store.db.close(); }
});

test('显式战役 id 查无记录即缺失：绝不回落另一场战役的旧槽镜像，计划书读取也拒绝大小写碰撞', () => {
  const { store, cs } = boot();
  try {
    cs.upsertCampaign({ id: 'camp-1', plan: { goal: 'g1' } });
    assert.equal(cs.getEffectiveCampaignPlan('camp-1')?.goal, 'g1');
    assert.equal(cs.getEffectiveCampaignPlan('camp-2'), null, '显式 id 查无记录必须缺失');
    assert.equal(cs.getEffectiveCampaignPlan('CAMP-1'), null, '大小写不同的 id 不是同一条记录');
    assert.equal(cs.getEffectiveCampaignPlan()?.goal, 'g1', '不带 id 仍走主活跃战役');
    cs.writePlanDoc('camp-1', '# doc\n');
    assert.equal(cs.readPlanDoc('camp-1'), '# doc\n');
    assert.throws(() => cs.readPlanDoc('CAMP-1'), /collide/i, '读路径必须拒绝大小写碰撞，不能读出另一场战役的计划书');
    assert.throws(() => cs.readPlanDoc('Camp-1'), /collide/i);
    assert.equal(cs.readPlanDoc('camp-none'), null, '无碰撞的缺失仍是 null');
  } finally { store.db.close(); }
});

test('旧入口拒绝仅大小写不同的战役 id，保留原计划和计划书', () => {
  const { store, cs } = boot();
  try {
    cs.upsertCampaign({ id: 'camp-1', plan: { goal: 'original' } });
    cs.writePlanDoc('camp-1', '# original\n');
    const previous = store.getMetaJson('campaign_plan');

    assert.throws(() => store.setMetaJson('campaign_plan', { campaign_id: 'CAMP-1', goal: 'duplicate' }), /collide/i);
    assert.deepEqual(cs.listCampaigns().map((c) => c.id), ['camp-1']);
    assert.equal(cs.getActiveCampaignId(), 'camp-1');
    assert.deepEqual(store.getMetaJson('campaign_plan'), previous);
    assert.equal(cs.readPlanDoc('camp-1'), '# original\n');
  } finally { store.db.close(); }
});

test('旧入口清空后，新活跃计划恢复活动指针和旧槽镜像', () => {
  const { dir, mainRoot, store, cs } = boot();
  try {
    cs.upsertCampaign({ id: 'camp-other', plan: { goal: 'other' } });
    cs.upsertCampaign({ id: 'camp-old', plan: { goal: 'old' } });
    store.setMetaJson('campaign_plan', null);
    cs.upsertCampaign({ id: 'camp-history', status: 'archived', plan: { goal: 'history' } });
    assert.equal(cs.getEffectiveCampaignPlan(), null);
    assert.equal(cs.getActiveCampaignId(), null);

    cs.upsertCampaign({ id: 'camp-new', plan: { goal: 'new' } });
    assert.equal(cs.getEffectiveCampaignPlan()?.campaign_id, 'camp-new');
    assert.equal(cs.getActiveCampaignId(), 'camp-new');
    assert.deepEqual(store.getMetaJson('campaign_plan'), { campaign_id: 'camp-new', goal: 'new' });
    assert.equal(cs.getCampaign('camp-old')?.status, 'archived');
  } finally { store.db.close(); }

  const reopened = new HufuStore(path.join(dir, 'hufu.sqlite'));
  try {
    const campaigns = new CampaignStore(reopened, { mainRoot });
    assert.equal(campaigns.getEffectiveCampaignPlan()?.campaign_id, 'camp-new');
    assert.equal(campaigns.getActiveCampaignId(), 'camp-new');
    assert.deepEqual(reopened.getMetaJson('campaign_plan'), { campaign_id: 'camp-new', goal: 'new' });
  } finally { reopened.db.close(); }
});

test('计划书读写共用同一上限：超限写入被拒且不留文件，已存在的超限文件读取时明确报错而不是静默截断', () => {
  const { store, cs } = boot();
  try {
    const LIMIT = 1_048_576;
    const dir = path.join(cs.mainRoot, '.hufu', 'plans');
    assert.throws(() => cs.writePlanDoc('camp-1', 'x'.repeat(LIMIT + 1)), /exceed|limit|上限/i);
    assert.equal(fs.existsSync(path.join(dir, 'camp-1.md')), false, '超限写入不留半截文件');
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], [], '超限写入不留临时文件');
    cs.writePlanDoc('camp-1', 'y'.repeat(LIMIT));
    assert.equal(cs.readPlanDoc('camp-1')!.length, LIMIT, '恰好等于上限可写可读');
    fs.writeFileSync(path.join(dir, 'camp-2.md'), 'z'.repeat(LIMIT + 1));
    assert.throws(() => cs.readPlanDoc('camp-2'), /exceed|limit|上限/i, '已有超限文件必须明确报告');
  } finally { store.db.close(); }
});
