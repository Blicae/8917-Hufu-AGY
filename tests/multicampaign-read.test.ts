import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CampaignStore } from '../src/campaign-store.ts';
import { completeSignals, readStateSignals, type BoardFacts } from '../src/hooks-notify.ts';
import { docPreviewRel, planDocGateOf, readDocPreview } from '../src/mcp-bulletin.ts';
import { openCtx, snapshot, writeStateMd } from '../src/mcp-snapshot.ts';
import { reviewGroupInflight } from '../src/sync-dispatch.ts';
import type { TicketRecord } from '../src/types.ts';

const BASE = 'a'.repeat(40), SHA = (n: number) => String(n % 10).repeat(40);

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

test('计划书预览只读已登记战役的受控落点：合法读盘、16 KiB 上限、脱敏，未登记与穿越一律拒绝', (t) => {
  const { c, cs, dir } = isolate(t);
  cs.upsertCampaign({ id: 'camp-a', plan: { goal: '战役 A' } });
  cs.writePlanDoc('camp-a', '# 战役 A 计划书\n凭据 AKIAIOSFODNN7EXAMPLE\n');
  cs.upsertCampaign({ id: 'camp-empty', plan: { goal: '无文件' } });
  cs.upsertCampaign({ id: 'camp-big', plan: { goal: '超预览上限' } });
  cs.writePlanDoc('camp-big', 'x'.repeat(20 * 1024));
  const gate = planDocGateOf(c.store.db, dir);
  assert.equal(docPreviewRel('plan', 'camp-a'), '.hufu/plans/camp-a.md');
  const ok = readDocPreview(dir, docPreviewRel('plan', 'camp-a'), gate);
  assert.equal(ok.truncated, false);
  assert.match(ok.text, /# 战役 A 计划书/);
  assert.doesNotMatch(ok.text, /AKIAIOSFODNN7EXAMPLE/, '预览必须脱敏');
  const big = readDocPreview(dir, docPreviewRel('plan', 'camp-big'), gate);
  assert.deepEqual([big.truncated, big.bytes, big.text.length], [true, 20 * 1024, 16384]);
  // 未登记 / 登记但文件不存在 / 没接登记闸门：一律 missing_doc，绝不回落主活跃战役的计划书。
  assert.throws(() => readDocPreview(dir, docPreviewRel('plan', 'camp-ghost'), gate), /missing_doc/);
  assert.throws(() => readDocPreview(dir, docPreviewRel('plan', 'camp-empty'), gate), /missing_doc/);
  assert.throws(() => readDocPreview(dir, '.hufu/plans/camp-a.md'), /missing_doc/);
  // 非法标识与路径穿越。
  assert.throws(() => docPreviewRel('plan', '../../etc/passwd'), /unsafe_path/);
  assert.throws(() => docPreviewRel('plan', 'a/b'), /unsafe_path/);
  assert.throws(() => docPreviewRel('plan', 'CON'), /invalid_owner/);
  assert.throws(() => docPreviewRel('plan', ''), /invalid_owner/);
  assert.throws(() => docPreviewRel('plan', 42), /invalid_owner/);
  assert.throws(() => readDocPreview(dir, '.hufu/plans/../../../evil.md'), /unsafe_path/);
  // doc_path 指向受控落点之外的战役不算登记。
  cs.upsertCampaign({ id: 'camp-out', plan: { goal: '越界' }, doc_path: path.join(dir, 'elsewhere.md') });
  assert.throws(() => readDocPreview(dir, docPreviewRel('plan', 'camp-out'), gate), /missing_doc/);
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
