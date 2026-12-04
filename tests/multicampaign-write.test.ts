import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CampaignStore } from '../src/campaign-store.ts';
import { openCtx } from '../src/mcp-snapshot.ts';
import { runSubmitTicket, runSubmitWave, setCampaign } from '../src/mcp-submit.ts';
import { assertSha40, type TicketRecord } from '../src/types.ts';

type Res = { isError?: boolean; content: Array<{ text?: string }> };
const text = (res: unknown): string => String((res as Res).content?.[0]?.text ?? '');
const isErr = (res: unknown): boolean => (res as Res).isError === true;

/** 真实 git 仓库 + 隔离配置：派单路径走真实 store / adapter，worktree 落点固定在夹具目录内。 */
function repoFixture(t: TestContext) {
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-mcamp-')));
  const git = (...args: string[]) => {
    const run = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { cwd: repo, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git('init', '-b', 'main');
  git('config', 'user.name', 'Campaign Fixture');
  git('config', 'user.email', 'campaign-fixture@example.com');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git('add', '-A');
  git('commit', '-m', 'base');
  const base_sha = assertSha40(git('rev-parse', 'HEAD'), 'fixture commit');
  fs.mkdirSync(path.join(repo, '.hufu'));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ tracker: { kind: 'local' } }));
  const saved = { HUFU_USER_CONFIG: process.env.HUFU_USER_CONFIG, HUFU_DB_PATH: process.env.HUFU_DB_PATH };
  process.env.HUFU_USER_CONFIG = path.join(repo, 'no-user-config.json');
  delete process.env.HUFU_DB_PATH;
  let ctx: ReturnType<typeof openCtx>;
  try { ctx = openCtx(repo, ''); }
  finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  t.after(() => {
    try { ctx.store.db.close(); } catch { /* 已关闭 */ }
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const item = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: id, worktree: path.join(repo, `wt-${id}`), branch: `feat/${id}`, base_sha, ...extra });
  /** 省略 worktree/branch：走自动派生，才会真正 await adapter.ensureWorktree。 */
  const autoItem = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: id, base_sha, ...extra });
  const record = (id: string, extra: Partial<TicketRecord> = {}): TicketRecord => ({
    id, title: id, state: 'queued', revision: 1, host: 'local', worktree: path.join(repo, `wt-${id}`), branch: `feat/${id}`,
    target_branch: 'main', base_sha, head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null,
    start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: ctx.store.now(), ...extra,
  });
  const campaigns = new CampaignStore(ctx.store, { cwd: repo });
  return { repo, base_sha, ctx, item, autoItem, record, campaigns };
}

test('多活跃战役下 hufu_set_campaign 拒绝隐式覆写，显式 campaign_id 才建改且保留其他活跃战役', (t) => {
  const { ctx, campaigns } = repoFixture(t);
  const flag = { mutated: false };
  assert.equal(isErr(setCampaign(ctx, { plan: { goal: 'A' } }, flag)), false, '首次立项保持旧兼容');
  assert.equal(isErr(setCampaign(ctx, { campaign_id: 'camp-b', plan: { goal: 'B' } }, flag)), false);
  assert.deepEqual(campaigns.activeCampaigns().map((c) => c.id).sort(), ['camp-b', 'legacy']);

  const ambiguous = setCampaign(ctx, { plan: { goal: 'C' } }, flag);
  assert.match(text(ambiguous), /^ambiguous_campaign: 存在多个活跃战役（camp-b, legacy），请显式传入 campaign_id$/);
  const statusOnly = setCampaign(ctx, { status: 'completed' }, flag);
  assert.match(text(statusOnly), /^ambiguous_campaign: /);
  assert.equal(campaigns.getCampaign('legacy')?.plan.goal, 'A', '多活跃战役下绝不隐式覆写');
  assert.equal(campaigns.getCampaign('camp-b')?.plan.goal, 'B');

  const updated = setCampaign(ctx, { campaign_id: 'camp-b', plan: { goal: 'B2' } }, flag);
  assert.equal(isErr(updated), false, text(updated));
  assert.equal(campaigns.getCampaign('camp-b')?.plan.goal, 'B2');
  assert.equal(campaigns.getCampaign('legacy')?.status, 'active', '改一个战役不得动另一个');
  assert.equal(ctx.store.getMetaJson<{ campaign_id?: string }>('campaign_plan')?.campaign_id, 'camp-b', '主活跃战役单向镜像到旧槽');
  assert.equal(campaigns.activeCampaigns().length, 2);
});

test('归档在飞战役被拒并列出未完票号；票全部终态后才允许归档', async (t) => {
  const { ctx, campaigns, item } = repoFixture(t);
  const flag = { mutated: false };
  setCampaign(ctx, { campaign_id: 'camp-a', plan: { goal: 'A' } }, flag);
  const submitted = await runSubmitTicket(ctx, { ...item('T-OPEN', { campaign_id: 'camp-a', allowed_files: ['src/a.ts'] }) }, flag);
  assert.equal(isErr(submitted), false, text(submitted));
  assert.equal(ctx.store.getTicket('T-OPEN')?.campaign_id, 'camp-a');

  const blocked = setCampaign(ctx, { campaign_id: 'camp-a', status: 'archived' }, flag);
  assert.match(text(blocked), /^campaign_has_open_tickets: camp-a 仍有未终态票（T-OPEN），不能归档$/);
  assert.equal(campaigns.getCampaign('camp-a')?.status, 'active');

  ctx.store.saveTicket({ ...ctx.store.getTicket('T-OPEN')!, state: 'merged' });
  const archived = setCampaign(ctx, { campaign_id: 'camp-a', status: 'archived' }, flag);
  assert.equal(isErr(archived), false, text(archived));
  assert.equal(campaigns.getCampaign('camp-a')?.status, 'archived');
  const unknown = setCampaign(ctx, { campaign_id: 'camp-none', status: 'completed' }, flag);
  assert.match(text(unknown), /^unknown_campaign: camp-none$/);
});

test('plan_markdown 在事务外原子写入主工作树计划书并登记 doc_path，旧 plan.doc 不当可读盘路径', (t) => {
  const { ctx, repo, campaigns } = repoFixture(t);
  const flag = { mutated: false };
  const res = setCampaign(ctx, { campaign_id: 'camp-doc', plan: { goal: 'D' }, plan_markdown: '# 计划书 v1\n' }, flag);
  assert.equal(isErr(res), false, text(res));
  const file = path.join(repo, '.hufu', 'plans', 'camp-doc.md');
  assert.equal(fs.readFileSync(file, 'utf8'), '# 计划书 v1\n');
  assert.equal(campaigns.getCampaign('camp-doc')?.doc_path, file);
  assert.equal(campaigns.readPlanDoc('camp-doc'), '# 计划书 v1\n');
  const legacy = setCampaign(ctx, { campaign_id: 'camp-doc', plan: { goal: 'D', doc: '../../etc/passwd' } }, flag);
  assert.equal(isErr(legacy), false, text(legacy));
  assert.equal(campaigns.getCampaign('camp-doc')?.plan.doc, '../../etc/passwd', '旧 plan.doc 只当文本保存');
  assert.equal(campaigns.readPlanDoc('camp-doc'), '# 计划书 v1\n', '绝不把 plan.doc 当成可读盘路径');
  const viaPlan = setCampaign(ctx, { campaign_id: 'camp-doc', plan: { goal: 'D', doc_markdown: '# v2\n' } }, flag);
  assert.equal(isErr(viaPlan), false, text(viaPlan));
  assert.equal(fs.readFileSync(file, 'utf8'), '# v2\n');
});

test('单活跃战役缺省自动归属且单战役空写集契约不破；多活跃缺省报错；非 active 战役禁止派新票', async (t) => {
  const { ctx, item, campaigns } = repoFixture(t);
  const flag = { mutated: false };
  setCampaign(ctx, { campaign_id: 'camp-a', plan: { goal: 'A' } }, flag);
  const auto = await runSubmitTicket(ctx, { ...item('T-AUTO', { allowed_files: ['src/a.ts'] }) }, flag);
  assert.equal(isErr(auto), false, text(auto));
  assert.equal(ctx.store.getTicket('T-AUTO')?.campaign_id, 'camp-a', '单活跃战役缺省自动归属');
  const empty = await runSubmitTicket(ctx, { ...item('T-EMPTY') }, flag);
  assert.equal(isErr(empty), false, `单战役内空写集契约不破: ${text(empty)}`);

  setCampaign(ctx, { campaign_id: 'camp-b', plan: { goal: 'B' } }, flag);
  const omitted = await runSubmitTicket(ctx, { ...item('T-OMIT') }, flag);
  assert.match(text(omitted), /^ambiguous_campaign: /);
  const wave = await runSubmitWave(ctx, { kick: false, tickets: [item('T-OMIT-W')] }, flag);
  assert.match(text(wave), /^ambiguous_campaign: /);
  assert.equal(ctx.store.getTicket('T-OMIT'), undefined);
  assert.equal(ctx.store.getTicket('T-OMIT-W'), undefined);

  setCampaign(ctx, { campaign_id: 'camp-c', plan: { goal: 'C' } }, flag);
  setCampaign(ctx, { campaign_id: 'camp-c', status: 'completed' }, flag);
  const inactive = await runSubmitTicket(ctx, { ...item('T-INACTIVE', { campaign_id: 'camp-c' }) }, flag);
  assert.match(text(inactive), /^campaign_not_active: camp-c 当前为 completed，不能派新票$/);
  const bad = await runSubmitTicket(ctx, { ...item('T-BAD', { campaign_id: '../evil' }) }, flag);
  assert.match(text(bad), /^invalid_campaign_id: /);
  const missing = await runSubmitTicket(ctx, { ...item('T-GONE', { campaign_id: 'camp-none' }) }, flag);
  assert.match(text(missing), /^unknown_campaign: camp-none$/);
  assert.equal(campaigns.activeCampaigns().map((c) => c.id).sort().join(','), 'camp-a,camp-b');
});

test('跨战役写集防撞：单票与批票共用同一判定，空写集跨战役视为全仓重叠', async (t) => {
  const { ctx, item } = repoFixture(t);
  const flag = { mutated: false };
  setCampaign(ctx, { campaign_id: 'camp-a', plan: { goal: 'A' } }, flag);
  setCampaign(ctx, { campaign_id: 'camp-b', plan: { goal: 'B' } }, flag);
  const first = await runSubmitTicket(ctx, { ...item('T-A1', { campaign_id: 'camp-a', allowed_files: ['src/a.ts'] }) }, flag);
  assert.equal(isErr(first), false, text(first));

  const single = await runSubmitTicket(ctx, { ...item('T-B1', { campaign_id: 'camp-b', allowed_files: ['src/a.ts'] }) }, flag);
  assert.match(text(single), /^allowed_files_collision: T-B1 x T-A1 \[src\/a\.ts\]$/);
  assert.equal(ctx.store.getTicket('T-B1'), undefined, '被拒的票绝不落库');

  const wave = await runSubmitWave(ctx, { kick: false, campaign_id: 'camp-b', tickets: [item('T-B2', { allowed_files: ['src/**'] }), item('T-B3', { allowed_files: ['docs/x.md'] })] }, flag);
  assert.match(text(wave), /^allowed_files_collision: T-B2 x T-A1 /);
  assert.equal(ctx.store.getTicket('T-B2'), undefined);
  assert.equal(ctx.store.getTicket('T-B3'), undefined);

  const empty = await runSubmitTicket(ctx, { ...item('T-B4', { campaign_id: 'camp-b' }) }, flag);
  assert.match(text(empty), /^allowed_files_collision: T-B4 x T-A1 \[全仓（空 allowed_files）\]$/);

  const dep = await runSubmitTicket(ctx, { ...item('T-B5', { campaign_id: 'camp-b', depends_on: ['T-A1'], allowed_files: ['src/a.ts'] }) }, flag);
  assert.equal(isErr(dep), false, `传递 depends_on 依赖豁免必须保留: ${text(dep)}`);
  const apart = await runSubmitTicket(ctx, { ...item('T-B6', { campaign_id: 'camp-b', allowed_files: ['lib/x.ts'] }) }, flag);
  assert.equal(isErr(apart), false, `跨战役不重叠的写集必须放行: ${text(apart)}`);

  const late = await runSubmitTicket(ctx, { ...item('T-A2', { campaign_id: 'camp-a' }) }, flag);
  assert.match(text(late), /^allowed_files_collision: T-A2 x T-B[56] \[全仓（空 allowed_files）\]/, '跨战役的空写集等于全仓重叠');
});

test('建树后的最终 persist 事务重验：并发归档与并发写集碰撞都在事务内被拒', async (t) => {
  const { ctx, autoItem, record, campaigns } = repoFixture(t);
  const flag = { mutated: false };
  setCampaign(ctx, { campaign_id: 'camp-a', plan: { goal: 'A' } }, flag);
  setCampaign(ctx, { campaign_id: 'camp-b', plan: { goal: 'B' } }, flag);

  ctx.adapter.ensureWorktree = async (_host: string, worktree: string) => {
    campaigns.setCampaignStatus('camp-a', 'archived');
    return { ok: true, worktree, created: false };
  };
  const archived = await runSubmitTicket(ctx, { ...autoItem('T-RACE-1', { campaign_id: 'camp-a', allowed_files: ['src/a.ts'] }) }, flag);
  assert.match(text(archived), /^campaign_not_active: camp-a$/);
  assert.equal(ctx.store.getTicket('T-RACE-1'), undefined, '并发归档后绝不能落库');

  campaigns.setCampaignStatus('camp-a', 'active');
  ctx.adapter.ensureWorktree = async (_host: string, worktree: string) => {
    ctx.store.putTicket(record('T-INTRUDER', { campaign_id: 'camp-a', allowed_files: ['src/a.ts'] }));
    return { ok: true, worktree, created: false };
  };
  const collide = await runSubmitTicket(ctx, { ...autoItem('T-RACE-2', { campaign_id: 'camp-b', allowed_files: ['src/a.ts'] }) }, flag);
  assert.match(text(collide), /^allowed_files_collision: T-RACE-2 x T-INTRUDER /);
  assert.equal(ctx.store.getTicket('T-RACE-2'), undefined, '最终事务内的写集重验必须拦住并发撞车');
  assert.equal(ctx.store.getTicket('T-INTRUDER')?.campaign_id, 'camp-a');
});
