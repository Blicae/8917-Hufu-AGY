import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CampaignStore } from '../src/campaign-store.ts';
import { openCtx, snapshot, writeStateMd } from '../src/mcp-snapshot.ts';
import { runSubmitTicket, runSubmitWave, setCampaign } from '../src/mcp-submit.ts';
import { HufuStore } from '../src/store.ts';
import * as trackerSync from '../src/tracker-sync.ts';
import { assertSha40, type CampaignPlan, type DetectedTracker, type HufuConfig, type TicketRecord } from '../src/types.ts';

type Res = { isError?: boolean; content: Array<{ text?: string }> };
const text = (res: unknown): string => String((res as Res).content?.[0]?.text ?? '');
const isErr = (res: unknown): boolean => (res as Res).isError === true;

/** 真实 git 仓库 + 隔离配置：派单路径走真实 store / adapter，worktree 落点固定在夹具目录内。 */
function repoFixture(t: TestContext, opts: { userConfig?: Record<string, unknown>; keepEnv?: boolean; origin?: string } = {}) {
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
  if (opts.origin) git('remote', 'add', 'origin', opts.origin);
  const base_sha = assertSha40(git('rev-parse', 'HEAD'), 'fixture commit');
  fs.mkdirSync(path.join(repo, '.hufu'));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ tracker: { kind: 'local' } }));
  const saved = { HUFU_USER_CONFIG: process.env.HUFU_USER_CONFIG, HUFU_DB_PATH: process.env.HUFU_DB_PATH };
  const restoreEnv = () => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
  const userFile = path.join(repo, 'user-config.json');
  if (opts.userConfig) fs.writeFileSync(userFile, JSON.stringify(opts.userConfig));
  process.env.HUFU_USER_CONFIG = opts.userConfig ? userFile : path.join(repo, 'no-user-config.json');
  delete process.env.HUFU_DB_PATH;
  let ctx: ReturnType<typeof openCtx>;
  try { ctx = openCtx(repo, ''); }
  finally { if (!opts.keepEnv) restoreEnv(); }
  t.after(() => { if (opts.keepEnv) restoreEnv(); });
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
  const created = setCampaign(ctx, { campaign_id: 'camp-a', plan: { goal: 'A' }, plan_markdown: '# 现有计划书\n' }, flag);
  assert.equal(isErr(created), false, text(created));
  const pathBefore = campaigns.getCampaign('camp-a')?.doc_path;
  const submitted = await runSubmitTicket(ctx, { ...item('T-OPEN', { campaign_id: 'camp-a', allowed_files: ['src/a.ts'] }) }, flag);
  assert.equal(isErr(submitted), false, text(submitted));
  assert.equal(ctx.store.getTicket('T-OPEN')?.campaign_id, 'camp-a');

  const blocked = setCampaign(ctx, { campaign_id: 'camp-a', status: 'archived', plan_markdown: '# 归档计划书\n' }, flag);
  assert.match(text(blocked), /^campaign_has_open_tickets: camp-a 仍有未终态票（T-OPEN），不能归档$/);
  assert.equal(campaigns.getCampaign('camp-a')?.status, 'active');
  assert.equal(campaigns.getCampaign('camp-a')?.doc_path, pathBefore);
  assert.equal(campaigns.readPlanDoc('camp-a'), '# 现有计划书\n');

  ctx.store.saveTicket({ ...ctx.store.getTicket('T-OPEN')!, state: 'merged' });
  const archived = setCampaign(ctx, { campaign_id: 'camp-a', status: 'archived', plan_markdown: '# 归档计划书\n' }, flag);
  assert.equal(isErr(archived), false, text(archived));
  assert.equal(campaigns.getCampaign('camp-a')?.status, 'archived');
  assert.equal(campaigns.readPlanDoc('camp-a'), '# 归档计划书\n');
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

test('同战役存量票同样进写集判定：单票与批票都拒，依赖豁免与终态放行不变', async (t) => {
  const { ctx, item } = repoFixture(t);
  const flag = { mutated: false };
  const scope = { campaign_id: 'camp-a' };
  setCampaign(ctx, { ...scope, plan: { goal: 'A' } }, flag);
  const first = await runSubmitTicket(ctx, item('T-S1', { ...scope, allowed_files: ['src/a.ts'] }), flag);
  assert.equal(isErr(first), false, text(first));
  assert.equal(ctx.store.getTicket('T-S1')?.campaign_id, 'camp-a');

  const single = await runSubmitTicket(ctx, item('T-S2', { ...scope, allowed_files: ['src/a.ts'] }), flag);
  assert.match(text(single), /^allowed_files_collision: T-S2 x T-S1 \[src\/a\.ts\]$/);
  assert.equal(ctx.store.getTicket('T-S2'), undefined, '被拒的票绝不落库');

  const wave = await runSubmitWave(ctx, { kick: false, ...scope, tickets: [item('T-S3', { allowed_files: ['src/**'] }), item('T-S4', { allowed_files: ['docs/x.md'] })] }, flag);
  assert.match(text(wave), /^allowed_files_collision: T-S3 x T-S1 /);
  assert.equal(ctx.store.getTicket('T-S3'), undefined);
  assert.equal(ctx.store.getTicket('T-S4'), undefined, '整批原子拒绝');

  const dep = await runSubmitTicket(ctx, item('T-S5', { ...scope, depends_on: ['T-S1'], allowed_files: ['src/a.ts'] }), flag);
  assert.equal(isErr(dep), false, `传递 depends_on 依赖豁免必须保留: ${text(dep)}`);
  const oneSide = await runSubmitWave(ctx, { kick: false, ...scope, tickets: [
    item('T-ONESIDE-1', { allowed_files: ['lib/**'] }), item('T-ONESIDE-2'),
  ] }, flag);
  assert.equal(isErr(oneSide), false, text(oneSide));

  ctx.store.saveTicket({ ...ctx.store.getTicket('T-S1')!, state: 'merged' });
  const stillBlocked = await runSubmitTicket(ctx, item('T-S7', { ...scope, allowed_files: ['src/a.ts'] }), flag);
  assert.match(text(stillBlocked), /^allowed_files_collision: T-S7 x T-S5 /, '终态票不再参与判定，仍在飞的同战役票照拦');
  ctx.store.saveTicket({ ...ctx.store.getTicket('T-S5')!, state: 'merged' });
  const freed = await runSubmitTicket(ctx, item('T-S8', { ...scope, allowed_files: ['src/a.ts'] }), flag);
  assert.equal(isErr(freed), false, `全部终态后放行: ${text(freed)}`);
});

// 已知边界锁定用例（用户裁决放行）：两侧都无战役归属时不参与跨批比对；改这条必须同步调整 tests/mcp-e2e.test.ts 的无战役契约。
test('两侧都未划入战役的历史派单保持旧契约：跨批同写集放行，本批内部照旧互拦', async (t) => {
  const { ctx, item } = repoFixture(t);
  const flag = { mutated: false };
  const first = await runSubmitTicket(ctx, item('T-U1', { allowed_files: ['src/a.ts'] }), flag);
  assert.equal(isErr(first), false, text(first));
  assert.equal(ctx.store.getTicket('T-U1')?.campaign_id, null);

  const second = await runSubmitTicket(ctx, item('T-U2', { allowed_files: ['src/a.ts'] }), flag);
  assert.equal(isErr(second), false, `未归属历史票不参与跨批判定（mcp-e2e 单战役契约）: ${text(second)}`);

  const wave = await runSubmitWave(ctx, { kick: false, tickets: [item('T-U3', { allowed_files: ['src/a.ts'] }), item('T-U4', { allowed_files: ['src/**'] })] }, flag);
  assert.match(text(wave), /^allowed_files_collision: T-U3 x T-U4 /, '本批内部照旧互拦');
  assert.equal(ctx.store.getTicket('T-U3'), undefined);
  assert.equal(ctx.store.getTicket('T-U4'), undefined);
});

test('所有归档入口都在状态写入的同一事务内校验最终成员：旧槽清空、显式归档与 ticket_ids 绑定都拦在飞票', async (t) => {
  const { ctx, item, record, campaigns } = repoFixture(t);
  const flag = { mutated: false };
  setCampaign(ctx, { campaign_id: 'camp-a', plan: { goal: 'A' } }, flag);
  const open = await runSubmitTicket(ctx, { ...item('T-KEEP', { campaign_id: 'camp-a', allowed_files: ['src/a.ts'] }) }, flag);
  assert.equal(isErr(open), false, text(open));
  ctx.store.putTicket(record('T-LOOSE'));

  const legacyClear = setCampaign(ctx, { plan: null }, flag);
  assert.match(text(legacyClear), /^campaign_has_open_tickets: camp-a 仍有未终态票（T-KEEP），不能归档$/);
  const explicitClear = setCampaign(ctx, { campaign_id: 'camp-a', plan: null }, flag);
  assert.match(text(explicitClear), /^campaign_has_open_tickets: camp-a 仍有未终态票（T-KEEP），不能归档$/);
  const bindArchive = setCampaign(ctx, { campaign_id: 'camp-a', status: 'archived', plan: { goal: 'A', ticket_ids: ['T-LOOSE'] } }, flag);
  assert.match(text(bindArchive), /^campaign_has_open_tickets: camp-a 仍有未终态票（T-KEEP, T-LOOSE），不能归档$/);
  assert.equal(ctx.store.getTicket('T-LOOSE')?.campaign_id, null, '被拒的归档绝不能留下票绑定');
  assert.equal(campaigns.getCampaign('camp-a')?.status, 'active', '被拒的归档绝不能改状态');

  ctx.store.saveTicket({ ...ctx.store.getTicket('T-KEEP')!, state: 'merged' });
  ctx.store.saveTicket({ ...ctx.store.getTicket('T-LOOSE')!, state: 'merged' });
  const archived = setCampaign(ctx, { campaign_id: 'camp-a', status: 'archived', plan: { goal: 'A', ticket_ids: ['T-LOOSE'] } }, flag);
  assert.equal(isErr(archived), false, text(archived));
  assert.equal(campaigns.getCampaign('camp-a')?.status, 'archived');
  assert.equal(ctx.store.getTicket('T-LOOSE')?.campaign_id, 'camp-a', '通过的归档才落最终成员');
});

const FAKE_API = `const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.HUFU_FAKE_CLI_LOG, args.join(' ') + '\\n');
const post = args.includes('POST');
process.stdout.write(args.some((a) => a.includes('/milestones')) ? (post ? '{"title":"M","number":7,"html_url":"https://example.com/milestone/7"}' : '[[]]') : (post ? '{"number":11,"state":"open"}' : '[]'));
`;
const FAKE_LABEL = `require('node:fs').appendFileSync(process.env.HUFU_FAKE_CLI_LOG, process.argv.slice(2).join(' ') + '\\n');
`;

test('sync_remote 只同步目标战役自己的票，且歧义检查先于任何远端写', (t) => {
  const { ctx, repo, record, campaigns } = repoFixture(t, { userConfig: { tracker: { kind: 'github', project: 'example/Hufu', cli: process.execPath } }, keepEnv: true });
  const log = path.join(repo, 'fake-cli.log');
  const savedLog = process.env.HUFU_FAKE_CLI_LOG;
  process.env.HUFU_FAKE_CLI_LOG = log;
  t.after(() => { if (savedLog === undefined) delete process.env.HUFU_FAKE_CLI_LOG; else process.env.HUFU_FAKE_CLI_LOG = savedLog; });
  const api = path.join(repo, 'api');
  fs.writeFileSync(path.join(repo, 'label'), FAKE_LABEL);
  const flag = { mutated: false };
  const remotePlan = { goal: 'A', milestone: 'M7', tracker_binding: { mode: 'bound_plan' as const, kind: 'github' as const, project: 'example/Hufu' } };
  setCampaign(ctx, { campaign_id: 'camp-a', plan: { goal: '原 A' } }, flag);
  ctx.store.putTicket(record('T-B', { campaign_id: 'camp-b' }));
  ctx.store.putTicket(record('T-A', { campaign_id: 'camp-a' }));

  const dbFile = path.join(ctx.store.dbDir, 'hufu.sqlite');
  const storeModule = fileURLToPath(new URL('../src/store.ts', import.meta.url));
  fs.writeFileSync(api, `
    if (process.argv.includes('POST') && process.argv.some((a) => a.includes('/milestones'))) {
      const { HufuStore } = require(${JSON.stringify(storeModule)});
      const other = new HufuStore(${JSON.stringify(dbFile)});
      other.setMetaJson('campaign_plan', { campaign_id: 'camp-b', goal: 'B', tracker_binding: { mode: 'bound_plan', kind: 'github', project: 'example/Hufu', milestone_number: 9 } });
      other.db.close();
    }
  ` + FAKE_API);
  const raced = setCampaign(ctx, { plan: remotePlan, sync_remote: true }, flag);
  assert.match(text(raced), /^ambiguous_campaign: /);
  assert.equal(campaigns.getCampaign('camp-a')?.plan.goal, '原 A');
  assert.equal(campaigns.getCampaign('camp-b')?.plan.tracker_binding?.milestone_number, 9);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /\/issues|\[T-B\]/, '归属变化后不得同步任何 Issue');

  fs.writeFileSync(api, FAKE_API);
  fs.writeFileSync(log, '');
  const bound = setCampaign(ctx, { campaign_id: 'camp-a', plan: remotePlan, sync_remote: true }, flag);
  assert.equal(isErr(bound), false, text(bound));
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  assert.ok(calls.some((line) => line.includes('milestone=7') && line.includes('[T-A]')), `目标战役自己的票必须同步: ${calls.join(' | ')}`);
  assert.equal(calls.some((line) => line.includes('milestone=9') || line.includes('[T-B]')), false, `绝不能碰别的战役的 Milestone 与票: ${calls.join(' | ')}`);

  const mark = calls.length;
  const ambiguous = setCampaign(ctx, { plan: { ...remotePlan, goal: 'C' }, sync_remote: true }, flag);
  assert.match(text(ambiguous), /^ambiguous_campaign: /);
  assert.equal(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length, mark, '歧义必须先于任何远端 Milestone / Issue 写入');
});

type CliCall = [file: string, args: string[]];
const trackerCfg = (tracker: Partial<HufuConfig['tracker']> = {}): HufuConfig => ({ tracker: { kind: 'auto', cli: 'auto', project: '', target_branch: 'main', ...tracker } } as HufuConfig);
function cliFixture(steps: Array<[CliCall, string | Error]>) {
  const exec = (file: string, args: string[], options: { shell: boolean; windowsHide: boolean; timeout: number }) => {
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    if (args[0] === '--version') assert.equal(options.timeout, 4000);
    const step = steps.shift();
    assert.ok(step, `unexpected command: ${file} ${args.join(' ')}`);
    assert.deepEqual([file, args], step[0]);
    if (step[1] instanceof Error) throw step[1];
    return step[1];
  };
  return { exec, done: () => assert.deepEqual(steps, []) };
}
const github: DetectedTracker = { kind: 'github', project: 'example/Hufu', cli: 'gh', cli_ready: true };
const boundPlan: CampaignPlan = { campaign_id: 'C1', goal: 'Ship C1', streams: [{ id: 'core', label: 'Core' }], tracker_binding: { mode: 'bound_plan' } };
function trackerTicket(id: string, state: TicketRecord['state'], extra: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id, state, title: 'Ship change', revision: 1, host: 'local', worktree: 'fixture-worktree', branch: `hufu/${id}`,
    target_branch: 'main', base_sha: 'b'.repeat(40), head_sha: 'a'.repeat(40), reviewed_sha: 'a'.repeat(40), author_family: 'coder',
    mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]',
    updated_at: '2026-01-01T00:00:00Z', ...extra,
  };
}

test('bound Issue observations avoid repeated CLI calls for open and closed tickets', (t) => {
  const store = new HufuStore(':memory:');
  t.after(() => store.db.close());
  const binding = { mode: 'bound_plan', kind: 'github', project: github.project, milestone_number: 7 };
  store.setMetaJson('campaign_plan', { ...boundPlan, tracker_binding: binding });
  const cfg = trackerCfg({ kind: 'github', project: github.project });
  const endpoint = 'repos/example/Hufu/issues';
  const origin: CliCall = ['git', ['-C', '/gh', 'remote', 'get-url', 'origin']];
  const list: CliCall = ['gh', ['api', `${endpoint}?milestone=7&state=all&per_page=100`, '--paginate', '--slurp', '--hostname', 'github.com']];
  const { exec, done } = cliFixture([
    [['gh', ['--version']], 'gh version 2.105.0\n'],
    [origin, 'https://github.com/example/Hufu.git\n'],
    [list, '[[{"title":"[T-1] Ship change","number":5,"state":"open"}]]'],
    [origin, 'https://github.com/example/Hufu.git\n'],
    [list, '[[{"title":"[T-1] Ship change","number":5,"state":"open"}]]'],
    [['gh', ['api', '-X', 'PATCH', `${endpoint}/5`, '-f', 'state=closed', '--hostname', 'github.com']], '{"number":5,"state":"closed"}'],
  ]);
  let calls = 0;
  const outsideTx: typeof exec = (file, args, opts) => {
    calls++;
    assert.equal(store.db.isTransaction, false);
    return exec(file, args, opts);
  };
  // 票必须先划入战役：未划入战役的票没有自己的绑定，绝不借用别的战役的 Milestone。
  const row = trackerTicket('T-1', 'queued', { campaign_id: 'C1' });
  store.putTicket(row);
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'upsert', undefined, outsideTx);
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'upsert', undefined, outsideTx);
  assert.equal(calls, 3);
  store.saveTicket({ ...row, state: 'merged' });
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'close_merged', undefined, outsideTx);
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'close_merged', undefined, outsideTx);
  assert.equal(calls, 6);
  assert.deepEqual(store.getMetaJson('tracker_issue_sync:github:example/Hufu:7'), { 'T-1': 'closed' });
  done();
});

test('issue sync stays inside each campaign own milestone: no cross-campaign writes and no full-store fallback', (t) => {
  const store = new HufuStore(':memory:');
  t.after(() => store.db.close());
  const cfg = trackerCfg({ kind: 'github', project: github.project });
  const bind = (id: string, milestone: number | null) => ({ campaign_id: id, goal: id, ...(milestone === null ? {} : { tracker_binding: { mode: 'bound_plan' as const, kind: 'github' as const, project: github.project, milestone_number: milestone } }) });
  store.setMetaJson('campaign_plan', bind('C-A', 7));
  store.setMetaJson('campaign_plan', bind('C-B', 9));
  store.setMetaJson('campaign_plan', bind('C-LOCAL', null));
  for (const [id, cid] of [['T-A', 'C-A'], ['T-B', 'C-B'], ['T-LOCAL', 'C-LOCAL'], ['T-LOOSE', undefined]] as const) store.putTicket(trackerTicket(id, 'queued', cid ? { campaign_id: cid } : {}));
  const calls: string[] = [];
  const exec = ((file: string, args: string[]) => {
    calls.push(`${file} ${args.join(' ')}`);
    if (args[0] === '--version') return 'gh version 2.105.0\n';
    if (file === 'git') return 'https://github.com/example/Hufu.git\n';
    return args.includes('POST') ? '{"number":11,"state":"open"}' : '[]';
  }) as unknown as typeof execFileSync;
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'upsert', undefined, exec);
  const posts = calls.filter((c) => c.includes('POST'));
  assert.equal(posts.length, 2, `每个绑定战役只建自己的 Issue: ${posts.join(' | ')}`);
  assert.ok(posts.some((c) => c.includes('milestone=7') && c.includes('[T-A]')), posts.join(' | '));
  assert.ok(posts.some((c) => c.includes('milestone=9') && c.includes('[T-B]')), posts.join(' | '));
  for (const stray of ['T-LOOSE', 'T-LOCAL']) assert.equal(calls.some((c) => c.includes(stray)), false, `${stray} 不得被写进任何 Milestone`);
  const mark = calls.length;
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'upsert', [], exec);
  assert.equal(calls.length, mark, '空成员列表必须零次远端写');
  store.putTicket(trackerTicket('T-A2', 'queued', { campaign_id: 'C-A' }));
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'upsert', [store.getTicket('T-A2')!], exec);
  const fresh = calls.slice(mark);
  assert.ok(fresh.some((c) => c.includes('POST') && c.includes('milestone=7') && c.includes('[T-A2]')), fresh.join(' | '));
  assert.equal(fresh.some((c) => c.includes('milestone=9') || c.includes('T-B')), false, 'A 战役的票绝不能写进 B 战役的 Milestone');
});

test('campaign prompts for remote binding and still uses local merge semantics', (t) => {
  const { ctx, repo } = repoFixture(t, { userConfig: { tracker: { kind: 'local' } }, keepEnv: true, origin: 'https://github.com/example/Hufu.git' });
  const git = (...args: string[]) => {
    const run = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { cwd: repo, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
  };
  const flag = { mutated: false };
  const data = JSON.parse(setCampaign(ctx, { plan: { goal: 'Ship C1' } }, flag).content[0]!.text);
  assert.equal(data.binding_prompt_hint, '检测到远端仓库 github:example/Hufu，开跑前请向用户显性确认绑定模式（bound_plan / bound_mr / local_only）');
  const board = snapshot(ctx);
  assert.equal(board.detected_tracker.kind, 'github');
  assert.equal(ctx.project, 'example/Hufu');
  assert.equal(board.tracker_kind, 'local');
  assert.deepEqual(board.today_workload, { merged_tickets: 0, dispatches: 0, input_tokens: 0, output_tokens: 0 });
  const invalid = setCampaign(ctx, { plan: { ...boundPlan, tracker_binding: { mode: 'other' } }, sync_remote: true }, { mutated: false });
  assert.equal(invalid.content[0]!.text, 'invalid_tracker_binding');
  const mismatch = setCampaign(ctx, { plan: { ...boundPlan, tracker_binding: { mode: 'bound_plan', kind: 'gitlab' } }, sync_remote: true }, { mutated: false });
  assert.equal(mismatch.content[0]!.text, 'tracker_binding_target_mismatch');
  assert.deepEqual(ctx.store.getMetaJson('campaign_plan'), { goal: 'Ship C1' });
  const local = setCampaign(ctx, { plan: { ...boundPlan, tracker_binding: { mode: 'local_only' } }, sync_remote: true }, flag);
  assert.equal(JSON.parse(local.content[0]!.text).binding_prompt_hint, undefined);
  assert.equal(flag.mutated, true);
  writeStateMd(ctx);
  assert.match(fs.readFileSync(path.join(repo, '.hufu', 'STATE.md'), 'utf8'), /- 远端绑定: local_only/);
  git('remote', 'set-url', 'origin', '../local.git');
  const fallback = setCampaign(ctx, { plan: boundPlan, sync_remote: true }, flag);
  assert.equal(JSON.parse(fallback.content[0]!.text).plan.tracker_binding.mode, 'local_only');
  assert.equal(ctx.store.getMetaJson<CampaignPlan>('campaign_plan')?.tracker_binding?.kind, 'local');
});

test('纯库内写路径不受 .hufu 外部 junction 影响；带 plan_markdown 时仍然拒写且不外泄', (t) => {
  const { ctx, repo, campaigns } = repoFixture(t);
  const flag = { mutated: false };
  const ext = path.join(path.dirname(repo), `ext-${path.basename(repo)}`);
  const dropLink = () => { try { fs.rmSync(path.join(repo, '.hufu'), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 已清理 */ } };
  t.after(() => { dropLink(); try { fs.rmSync(ext, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* 已清理 */ } });
  fs.mkdirSync(path.join(ext, 'states'), { recursive: true });
  fs.writeFileSync(path.join(ext, 'config.json'), JSON.stringify({ tracker: { kind: 'local' } }));
  dropLink();
  fs.symlinkSync(ext, path.join(repo, '.hufu'), 'junction');

  const plain = setCampaign(ctx, { campaign_id: 'camp-j', plan: { goal: 'J' } }, flag);
  assert.equal(isErr(plain), false, `纯库内立项不得因 junction 拒单: ${text(plain)}`);
  assert.equal(campaigns.getCampaign('camp-j')?.plan.goal, 'J');

  const withDoc = setCampaign(ctx, { campaign_id: 'camp-j', plan_markdown: '# 不许外泄\n' }, flag);
  assert.match(text(withDoc), /^invalid_campaign_id: camp-j$/);
  assert.equal(fs.existsSync(path.join(ext, 'plans')), false, '绝不把计划书写进外部目录');
  assert.equal(campaigns.getCampaign('camp-j')?.doc_path, null);
});
