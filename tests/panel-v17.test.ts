import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { overviewControls, panoramaHTML, streamsOf } from '../src/ui/panorama.ts';
import {
  boardHTML, bulletinTodayOf, canvasRows, historyTicketCount, isReleaseUrl, overviewHTML, progressRows, rowsOf, scopeRows, translate, uiTerms, visibleBulletinsOf, type Snap,
} from '../src/ui/views.ts';
import { autopilotBriefHTML, autopilotChrome, canSwitchWorkspace, dispatchPanelAction, updateCapsuleHTML, type PanelActionContext, type PanelSnap } from '../src/ui/panel-actions.ts';
import { guardDockHTML, planHTML, policyHTML, routeStagesHTML, runtimeHTML, scoreHTML } from '../src/ui/views-tabs.ts';

const t = (key: string) => translate('zh', key);
const runtimeOpts = { lang: 'zh' as const, openTasks: new Set<string>(), taskDetailHTML: () => '', streamId: null };
const ui = (name: string) => readFileSync(new URL(`../src/ui/${name}`, import.meta.url), 'utf8');
class ClickTarget {
  readonly classList = { contains: () => false };
  attached = true;
  readonly dataset: { act?: string; id?: string };
  parent?: ClickTarget;

  constructor(dataset: ClickTarget['dataset'] = {}, parent?: ClickTarget) {
    this.dataset = dataset;
    this.parent = parent;
  }

  closest(selector: string): ClickTarget | null {
    const act = this.dataset.act;
    if (act && (selector.includes('[data-act]') || selector.includes(`[data-act="${act}"]`))) return this;
    return this.parent?.closest(selector) ?? null;
  }
}

function delegatedClick(state: Record<string, unknown>): (target: ClickTarget) => void {
  const registration = ui('panel.ts').match(/^board\.addEventListener\('click', [\s\S]*?^\}\);/m)?.[0];
  assert.ok(registration);
  let handler: ((ev: { target: ClickTarget }) => void) | undefined;
  Object.assign(state, {
    Element: ClickTarget, HTMLElement: ClickTarget, rowsOf, last: {}, canSwitchWorkspace, isGlobalSurface: true, selectedWorkspace: null,
    board: {
      addEventListener: (_event: string, listener: typeof handler) => { handler = listener; },
      contains: (target: ClickTarget) => target.attached,
    },
  });
  runInNewContext(stripTypeScriptTypes(registration), state);
  const click = handler;
  assert.ok(click);
  return (target) => click({ target });
}
const overview = (snap: Snap, extra: Record<string, unknown> = {}) => {
  const rows = rowsOf(snap);
  const scoped = scopeRows(snap, false);
  return overviewHTML(snap, rows, {
    lang: 'zh', t, showDone: false, guardPinned: false, debtOpen: false, briefOpen: false, showRel: false,
    openTasks: new Set(), docButtons: '', todayLabel: '今日推进', controls: '', panorama: null, streamId: null,
    taskDetailHTML: () => '',
    runtime: runtimeHTML(snap, scoped, runtimeOpts),
    routes: routeStagesHTML(scoped, null),
    ...extra,
  });
};

test('panorama and route chips default to the active plan and can reveal older tickets', () => {
  const snap = {
    plan: { goal: '收复测试目标', ticket_ids: ['T-A'], streams: [{ id: 'alpha', label: '甲线' }] },
    flying: [
      { id: 'T-A', title: '当前票', state: 'running', stream_id: 'alpha', wave: 2 },
      { id: 'T-OLD', title: '历史票', state: 'queued', stream_id: 'beta', wave: 1 },
    ],
    history_done: [{ id: 'T-HIST', title: '更早票', state: 'merged', stream_id: 'beta', wave: 1 }],
  } as Snap;
  const all = rowsOf(snap, true);
  assert.deepEqual(canvasRows(snap, false).map((row) => row.id), ['T-A']);
  assert.deepEqual(canvasRows(snap, true).map((row) => row.id), ['T-A', 'T-OLD', 'T-HIST']);
  const hidden = panoramaHTML(snap, all, streamsOf(snap, all), null, undefined, 'zh');
  assert.match(hidden, /data-id="T-A"/);
  assert.match(hidden, /data-wave-key="W2"[\s\S]*第二波/);
  assert.match(hidden, /<svg class="conduit-svg pan-wires"/);
  assert.doesNotMatch(hidden, /T-OLD|T-HIST|data-wave-key="W1"/);
  const shown = panoramaHTML(snap, all, streamsOf(snap, all), null, undefined, 'zh', true);
  assert.match(shown, /T-OLD/);
  assert.match(shown, /T-HIST/);
  const controls = overviewControls(streamsOf(snap, scopeRows(snap, false)), null, 'zh', false, historyTicketCount(snap));
  assert.match(controls, /历史 \(\+2\)/);
  assert.match(controls, /甲线/);
  assert.doesNotMatch(controls, /beta/);
  snap.plan_scope = { scoped: true, member_ids: ['T-A'], history: { done_total: 242, done_outside: 240, live_outside: 3 } };
  assert.equal(historyTicketCount(snap), 243);
  const src = ui('panel.ts');
  assert.match(src, /act === 'pan-ticket'/);
  assert.match(src, /act === 'pan-focus-active'/);
  assert.doesNotMatch(src, /pointerover/);
});

test('crystal cells drop the merged glyph and fold finished history', () => {
  const snap = {
    plan: { ticket_ids: ['T-RUN'] },
    flying: [{ id: 'T-RUN', title: '在飞', state: 'running', host: 'local' }],
    done: [{ id: 'T-OK', title: '已合', state: 'merged', host: 'local' }],
  } as Snap;
  const rows = rowsOf(snap);
  const folded = runtimeHTML(snap, rows, runtimeOpts);
  assert.match(folded, /任务进度/);
  assert.match(folded, /含历史 \(\+1\)/);
  assert.match(folded, /data-id="T-RUN"/);
  assert.doesNotMatch(folded, /data-id="T-OK"|dc-core[^>]*>合<|>合</);
  const open = runtimeHTML(snap, rows, { ...runtimeOpts, showHistory: true });
  assert.match(open, /data-id="T-OK"/);
  assert.match(open, /仅当前计划/);
  assert.doesNotMatch(open, /dc-core[^>]*>合</);
  assert.doesNotMatch(folded, /COMBO|战果消除/);
  assert.doesNotMatch(runtimeHTML({}, rows, runtimeOpts), /data-act="pan-history"/);
});

test('crystal cells keep current merges and older unfinished tickets visible, and open historical details', () => {
  const snap = {
    plan: { goal: '新计划', ticket_ids: ['T-CURRENT'] },
    done: [{ id: 'T-CURRENT', title: '本计划已合', state: 'merged', host: 'local' }],
    flying: [
      { id: 'T-OLD-RUN', title: '旧计划仍在执行', state: 'running', host: 'builder' },
      { id: 'T-OLD-READY', title: '旧计划仍待合', state: 'ready_to_merge', host: 'builder' },
    ],
    history_done: [{ id: 'T-OLD-DONE', title: '旧计划历史', state: 'merged', host: 'local' }],
  } as Snap;
  const rows = progressRows(snap, false);
  assert.deepEqual(rows.map((row) => row.id), ['T-OLD-RUN', 'T-OLD-READY', 'T-CURRENT']);
  const html = runtimeHTML(snap, rows, runtimeOpts);
  assert.match(html, /data-id="T-OLD-RUN"/);
  assert.match(html, /data-id="T-OLD-READY"/);
  assert.match(html, /data-id="T-CURRENT"[^>]*><span class="dc-core core-merged"><\/span>/);
  assert.doesNotMatch(html, /data-id="T-OLD-DONE"/);
  const historical = progressRows(snap, true);
  assert.match(runtimeHTML(snap, historical, { ...runtimeOpts, showHistory: true }), /data-act="progress-ticket" data-id="T-OLD-DONE" data-hover-ticket="T-OLD-DONE" aria-expanded="false"/);
  const requests: string[] = [];
  const state = {
    hostPopOpen: false, wsPopOpen: false, apPopOpen: false, showHistory: true, progressTicket: null, detailCache: new Map(),
    wideSurface: () => false,
    loadDetail: (id: string) => requests.push(id), render() {},
  };
  const click = delegatedClick(state);
  const cell = new ClickTarget({ act: 'progress-ticket', id: 'T-OLD-DONE' });
  click(new ClickTarget({}, cell));
  assert.deepEqual(requests, ['T-OLD-DONE']);
  const selected = {
    ...runtimeOpts, showHistory: true, progressTicket: state.progressTicket,
    taskDetailHTML: (row: (typeof historical)[number]) => `<p>详情 · ${row.id}</p>`,
  };
  const expanded = runtimeHTML(snap, historical, selected);
  const matrix = expanded.match(/<section class="matrix-panel">[^]*?<\/section>/)?.[0] ?? '';
  assert.match(matrix, /data-id="T-OLD-DONE" data-hover-ticket="T-OLD-DONE" aria-expanded="true"/);
  assert.match(matrix, /<p>详情 · T-OLD-DONE<\/p>/);
  assert.doesNotMatch(runtimeHTML(snap, historical, { ...selected, wide: true }), /详情 · T-OLD-DONE/);
  assert.doesNotMatch(runtimeHTML(snap, rows, { ...selected, showHistory: false }), /详情 · T-OLD-DONE/);
  click(cell);
  assert.equal(state.progressTicket, null);
});

test('overview leads with the campaign goal and folds workload plus parked tickets', () => {
  const snap = {
    plan: { goal: '收复测试目标' },
    flying: [{ id: 'T-A', title: '当前票', state: 'running', host: 'local' }],
    today_workload: { merged_tickets: 3, dispatches: 7, input_tokens: 120, output_tokens: 40 },
    autopilot: {
      active: false, status: 'partial_parked', pid: 7, started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(),
      deadline_at: new Date().toISOString(), ticket_ids: ['T-A'], merged_count: 0, parked_count: 1, chain_waiting: 0,
      parked_tickets: [{ id: 'T-PARK', reason: '卡因：等主会话裁' }],
    },
  } as Snap;
  const html = overview(snap);
  assert.ok(html.indexOf('当前战役目标') < html.indexOf('收复测试目标'));
  assert.match(html, /<h2>收复测试目标<\/h2>/);
  assert.doesNotMatch(html, /class="ov-id"/);
  assert.match(html, /data-act="workload"[^>]*aria-expanded="false"/);
  assert.match(html, /今日工作量摘要/);
  assert.match(html, /模型调用 7/);
  assert.doesNotMatch(html, /外模派发/);
  const parked = overview(snap, { parkedOpen: true });
  assert.match(parked, /部分暂停待确认/);
  assert.match(parked, /T-PARK/);
  assert.match(parked, /卡因：等主会话裁/);
  assert.doesNotMatch(html, /T-PARK/);
});

test('runtime omits unstable host concurrency and external quota scraping while keeping local/remote crystal halos', () => {
  const snap = {
    flying: [
      { id: 'T-LOC', title: '本机编码', state: 'running', host: 'local' },
      { id: 'T-REM', title: '远端在飞', state: 'running', host: 'lab' },
    ],
    host_health: {
      host: 'lab', sampled_at: '2026-12-03T00:00:00Z', mem_total_gib: 32, mem_avail_gib: 20, mem_used_pct: 37, cpu_cores: 8,
      load1: 1.5, load_ratio: 0.2, disk_avail_gib: 100, disk_used_pct: 40, in_flight: 1, recent_429_count_60s: 0, zone: 'green',
    },
    telemetry: {
      source: 'builtin-orca', stale: false, checked_at: '2026-12-03T00:00:00Z',
      pools: { local: { pool: 'local', decision: 'ok', used_pct: 10, cap_pct: 80, hours_to_reset: 1 } },
    },
    slots: [
      { id: 'a', label: '三路竞速分诊', summary: '', review_mode: 'dual', max_parallel: 3 },
      { id: 'd', label: '标准特性双审', summary: '', review_mode: 'dual', max_parallel: 4 },
    ],
  } as Snap;
  const html = runtimeHTML(snap, rowsOf(snap), runtimeOpts);
  assert.match(html, /class="dual-cell host-local"/);
  assert.match(html, /class="dual-cell host-remote"/);
  assert.match(html, /本机 1/);
  assert.match(html, /远端 1/);
  assert.doesNotMatch(html, /执行主机与并发|capacity-slot|外部额度池|Orca|三路竞速分诊|标准特性双审|GOLDEN_SLOTS/);
  assert.doesNotMatch(ui('views-tabs.ts'), /['"`]Orca['"`]/);
});

test('critical context is not reported as calm and auto-opens the session guard', () => {
  const snap = { guard: { context_level: 'critical' as const, context_tokens: 490000, observed_compact_tokens: 512000, compactions: 0, prior_debt: 0 } } as Snap;
  const html = guardDockHTML(snap, '', false);
  assert.match(html, /临界 · 重锚 0 · 待收口 0/);
  assert.doesNotMatch(html, /平稳/);
  assert.match(ui('panel.ts'), /guardPinned \?\? \(num0\(guard\.prior_debt\) > 0 \|\| band\.level === 'critical'\)/);
});

test('V16 overview puts crystal matrix and live monitor above STAGE HUD without redundant full task dump', () => {
  const snap = {
    plan: { goal: '收复测试目标', ticket_ids: ['T-A'], streams: [{ id: 'alpha', label: '甲线' }] },
    flying: [{ id: 'T-A', title: '当前票', state: 'running', stream_id: 'alpha' }],
  } as Snap;
  const html = overview(snap);
  const goal = html.indexOf('当前战役目标');
  const matrix = html.indexOf('任务进度');
  const live = html.indexOf('运行中任务');
  const routes = html.indexOf('路线推进');
  assert.ok(goal >= 0 && goal < matrix && matrix < live && live < routes);
  assert.doesNotMatch(html, /活跃与今日任务/);
  const css = ui('panel.css');
  assert.match(css, /\.task-row \.seal-he, \.fly-item \.seal-he \{[^}]*left:\s*8px/);
  assert.match(css, /\.task-main, \.fly-top \{[^}]*padding-left:\s*34px/);
  assert.match(css, /\.war-tile\.anim-merged \.wt-r2 \{[^}]*padding-right:\s*30px/);
});

test('overlays close from the backdrop and from Escape', () => {
  const src = ui('panel.ts');
  assert.match(src, /ev\.key !== 'Escape'/);
  assert.match(src, /function closeTopLayer\(\)/);
  assert.match(src, /t\.classList\.contains\('modal-veil'\)/);
  assert.match(src, /doc-veil/);
  assert.match(src, /wizard-veil/);
  assert.match(src, /panoramaTicket && t\.closest\('#canvas-pane, \.panorama'\) && !t\.closest\('\.canvas-detail'\)/);
  assert.match(src, /hostPopOpen && !t\.closest\('#host-pop, \[data-act="host-health"\]'\)/);
  assert.match(src, /wsPopOpen && !t\.closest\('#ws-pop, \[data-act="ws-toggle"\]'\)/);
  assert.match(ui('wizard.ts'), /modal-veil wizard-veil/);
  assert.match(ui('wizard.ts'), /class="modal-veil"/);
});

test('the host details and workspace menu switch with one click in both directions', () => {
  const host = new ClickTarget({ act: 'host-health' });
  let hostChild = new ClickTarget({}, host);
  let workspace = new ClickTarget({ act: 'ws-toggle' });
  const state = {
    hostPopOpen: true, wsPopOpen: false, apPopOpen: false, panoramaTicket: null,
    syncChrome() {
      // Rebuilding the header replaces the workspace button and the host button's children.
      hostChild.parent = undefined;
      workspace.attached = false;
      hostChild = new ClickTarget({}, host);
      workspace = new ClickTarget({ act: 'ws-toggle' });
    },
  };
  const click = delegatedClick(state);
  click(workspace);
  assert.equal(state.hostPopOpen, false);
  assert.equal(state.wsPopOpen, true);
  click(hostChild);
  assert.equal(state.hostPopOpen, true);
  assert.equal(state.wsPopOpen, false);
  click(host);
  assert.equal(state.hostPopOpen, false);
  click(workspace);
  click(new ClickTarget());
  assert.equal(state.wsPopOpen, false);
});

test('rules and templates use separate words, with drafts folded', () => {
  const snap = {
    executors: { coding: ['writer'], review: ['reader'], coding_tiers: { tier1: ['writer'] }, review_tiers: { tier1: ['reader'] } },
    capsules: [
      { capsule_id: 'CAP-KEEP', title: '先划分写集', summary: '隐藏编号', stack_bucket: null, status: 'active', mode: 'advisory', verified_saves: 2 },
      { capsule_id: 'CAP-LOCK', title: '同族不得自审', summary: '隐藏编号', stack_bucket: null, status: 'active', mode: 'enforce', verified_saves: 1 },
      { capsule_id: 'CAP-HIT', title: '越界即停', summary: '隐藏编号', stack_bucket: null, status: 'tripped', mode: 'enforce', verified_saves: 1 },
      { capsule_id: 'CAP-STALE', title: '过期强制规则', summary: '隐藏编号', stack_bucket: null, status: 'stale', mode: 'enforce', verified_saves: 1 },
      { capsule_id: 'CAP-DRAFT', title: '零样本草稿标题', summary: '不应默认出现', stack_bucket: null, status: 'draft', mode: 'advisory', verified_saves: 0 },
    ],
    slots: [{ id: 'std-feature-dual', label: '标准特性双审', summary: '双审', review_mode: 'dual', max_parallel: 4 }],
  } as Snap;
  const html = policyHTML(snap, false, t);
  assert.match(html, /先划分写集/);
  assert.match(html, /data-mode="advisory"/);
  assert.match(html, /观察中/);
  assert.match(html, /data-mode="enforce"/);
  assert.match(html, /已生效/);
  assert.match(html, /data-mode="tripped"/);
  assert.match(html, /已拦截/);
  const stale = html.match(/<article class="capsule-card" data-mode="stale">[^]*?<\/article>/)?.[0] ?? '';
  assert.match(stale, /过期强制规则/);
  assert.match(stale, /已过期 · enforce/);
  assert.doesNotMatch(stale, /已生效/);
  assert.match(html, /展开零样本草稿 \(1\)/);
  assert.doesNotMatch(html, /零样本草稿标题|CAP-KEEP|兵书残页|锦囊/);
  assert.match(policyHTML(snap, false, t, true), /零样本草稿标题/);
  assert.match(html, /title="编排模板">编排模板 · 标准特性双审/);
  assert.doesNotMatch([ui('views.ts'), ui('views-tabs.ts'), ui('panorama.ts'), ui('panel.ts'), ui('panel-actions.ts'), ui('wizard.ts')].join('\n'), /锦囊/);
  const plan = planHTML({ capsules: snap.capsules, plan: { goal: '目标', streams: [] } } as Snap);
  assert.match(plan, /经验规则 4 条/);
  assert.match(plan, /零样本草稿 1 条已折叠/);
  assert.doesNotMatch(plan, /先划分写集|CAP-KEEP/);
});

test('each plan stream has a progress bar, plan waves collapse, and the feed opens on a dated timeline', () => {
  const planSnap = {
    plan: { goal: '目标', streams: [{ id: 'alpha', label: '甲线' }], wave_slots: { '1': { label: '首波' } } },
    streams: [{ id: 'alpha', label: '甲线', merged: 1, total: 4 }],
  } as Snap;
  const plan = planHTML(planSnap);
  assert.match(plan, /路线进度/);
  assert.match(plan, /class="stage-energy-bar stream-bar"/);
  assert.match(plan, /width:25%/);
  assert.match(plan, /data-act="plan-wave-toggle" data-wave="1" aria-expanded="true"/);
  assert.match(planHTML(planSnap, [], new Set(['1'])), /data-act="plan-wave-toggle" data-wave="1" aria-expanded="false"/);
  const snap = { bulletin: [{ seq: 1, ts: new Date().toISOString(), ticket_id: 'T-1', host: 'local', executor: 'codex', level: 'info', text: '推进了一步', role: 'impl', duration_ms: 90_000 }] } as Snap;
  const rows = rowsOf(snap);
  const feed = boardHTML(snap, rows, {
    lang: 'zh', t, boardTicket: null, boardView: 'stream', boardFilter: 'all', boardLimit: 40, showDone: true,
    openMs: new Set(), openStream: new Set(), feed: visibleBulletinsOf(snap, rows, true), emptyDigestMsg: '',
  });
  assert.match(feed, /class="diary-list timeline"/);
  assert.match(feed, /class="tl-day-sep"><span>今天/);
  assert.match(feed, /class="tl-rail-time"><b>\d{2}:\d{2}<\/b><small>/);
  assert.match(feed, /时间轴/);
  assert.match(ui('panel.ts'), /let boardView: 'stream' \| 'digest' = 'stream'/);
  assert.match(ui('panel.css'), /\.diary-list\.timeline \{[^}]*border-left:/);
});

test('a zero-sample host does not fall back to the whole-repo scorecard', () => {
  const model = {
    id: 'UNIQUE-ALL', executor: 'shared', role: '编码', score: 80, delta: 0, rel: 20, low_rev: 20, quality: 20, eff: 20,
    runs: 3, rework: 0, avg_dur_s: 10, first_pass_rate: 100,
  };
  const day = { key: 'live', label: '今日', live: true, avg: 80, runs: 3, first_pass: 100, models: [model] };
  const snap = { scorecard_by_host: { all: [day] }, scorecard: [day] } as Snap;
  const html = scoreHTML(snap, [], { lang: 'zh', t, scoreMode: 'version', showLegacy: false, scoreKey: null, scoreHost: 'builder', openDims: new Set() });
  assert.match(html, /按执行主机/);
  assert.match(html, /该执行主机暂无样本/);
  assert.doesNotMatch(html, /UNIQUE-ALL/);
});

test('policy order, Orca-free routing hint, drift banner, and the autopilot term follow the snapshot', () => {
  const baseSnap = {
    executors: {
      coding: ['writer'], review: ['reader'],
      coding_tiers: { tier1: ['writer'], tier2: ['standby'], escalation: ['last'] },
      review_tiers: { tier1: ['reader'] },
    },
    routing: { strategy: 'static', soft_cap_pct: 70, urgent_weight_exp: 1.4, on_all_capped: 'freeze', stale_policy: 'ignore' },
  } as Snap;
  const noTel = policyHTML(baseSnap, false, t);
  const codes = noTel.indexOf('谁来写代码');
  const reviews = noTel.indexOf('谁来独立把关');
  assert.ok(codes >= 0 && codes < noTel.indexOf('梯队一') && noTel.indexOf('梯队一') < reviews);
  assert.ok(reviews < noTel.indexOf('把关一'));
  assert.match(noTel, /无需外部额度/);
  assert.doesNotMatch(noTel, /紧急指数|软顶/);
  const withTel = policyHTML({
    ...baseSnap,
    telemetry: { source: 'builtin', stale: false, checked_at: '2026-12-04T00:00:00Z', pools: { writer: { pool: 'writer', decision: 'ok', used_pct: 20, cap_pct: 70, hours_to_reset: 2 } } },
  }, false, t);
  assert.match(withTel, /紧急指数 1.4 · 软顶 70%/);
  const src = ui('panel.ts');
  assert.match(src, /connEl\.className = 'conn-banner drift-banner'/);
  assert.match(src, /mcp_drift\?\.stale/);
  assert.match(src, /重新开启 hufu-agy 重载/);
  assert.equal(uiTerms({} as Snap).autopilot, '自动推进');
  assert.equal(uiTerms({ terms: { autopilot: '守夜人' } } as Snap).autopilot, '守夜人');
  const autopilot = { active: true, status: 'running' as const, pid: 1, started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(), deadline_at: new Date().toISOString(), ticket_ids: [] as string[], merged_count: 0, parked_count: 0, chain_waiting: 0 };
  const live = overview({ autopilot, flying: [{ id: 'T-A', title: '当前', state: 'running' }] });
  assert.match(live, /自动推进/);
  assert.doesNotMatch(live, /夜巡|无人值守/);
  const renamed = overview({
    terms: { autopilot: '守夜人' },
    autopilot,
    flying: [{ id: 'T-A', title: '当前', state: 'running' }],
  });
  assert.match(renamed, /守夜人/);
  assert.doesNotMatch(renamed, /无人值守|夜巡/);
  assert.doesNotMatch([ui('panel.ts'), ui('panel-actions.ts'), ui('views.ts'), ui('views-tabs.ts'), ui('wizard.ts'), ui('panorama.ts')].join('\n'), /夜巡/);
});

test('the narrow header stays on one row and the session drawer starts slim', () => {
  const css = ui('panel.css');
  assert.match(css, /\.hdr, \.brand, \.hdr-right \{ flex-wrap: nowrap; \}/);
  assert.match(css, /\.brand \{ flex: 1; min-width: 0; width: auto; \}/);
  const narrow = css.match(/@media \(max-width: 520px\) \{[^]*?\n\}/)?.[0] ?? '';
  assert.match(narrow, /\.hdr \.launch-btn, \.surface-btn, \.lang-btn, \.sync-clock-bar, \.hdr-meta \{ display: none; \}/);
  assert.doesNotMatch(narrow, /(?<!\.hdr )\.launch-btn, \.surface-btn/);
  assert.doesNotMatch(narrow, /\.brand \{[^}]*width:\s*100%|\.hdr-right \{[^}]*width:\s*100%/);
  const closed = guardDockHTML({ guard: { reanchors: 2, prior_debt: 1 } } as Snap, '<button type="button" data-act="doc" data-doc="state">STATE</button><button type="button" data-act="doc" data-doc="handoff">交接</button>', false);
  assert.match(closed, /会话状态/);
  assert.match(closed, /待收口 · 重锚 2 · 待收口 1/);
  assert.match(closed, />STATE</);
  assert.match(closed, />交接</);
  assert.doesNotMatch(closed, /state-doc-glance|100%|ho-prog/);
  assert.match(guardDockHTML({ state_doc: { text: '会话正文', lines: ['会话正文'], bytes: 8, truncated: false, version: 1 } } as Snap, '', true), /会话正文/);
});

test('the today badge uses today’s count and the stylesheet stays inside the line cap', () => {
  const snap = {
    today_events_count: 2, events_total: 40, bulletin_total: 40,
    bulletin: Array.from({ length: 9 }, (_, i) => ({ seq: i, ts: new Date().toISOString(), ticket_id: 'T-1', host: 'local', executor: 'codex', level: 'info' as const, text: 'x', role: 'impl' as const })),
  } as Snap;
  assert.equal(bulletinTodayOf(snap), 2);
  const html = runtimeHTML(snap, [], runtimeOpts);
  assert.match(html, /title="累计 40 条"/);
  assert.match(html, /<b>2<\/b><span>今日战报<\/span>/);
  const css = ui('panel.css');
  assert.ok(css.split(/\r?\n/).length <= 950, `panel.css lines ${css.split(/\r?\n/).length}`);
  for (const file of ['panel.ts', 'panel-actions.ts', 'views.ts', 'views-tabs.ts', 'panorama.ts', 'wizard.ts']) {
    const lines = ui(file).split(/\r?\n/).length;
    assert.ok(lines <= 800, `${file} lines ${lines}`);
  }
  for (const color of ['#131210', '#F4F1EA', '#62A8CE', '#E58E3C', '#A280E0']) assert.match(css, new RegExp(color, 'i'));
});

test('the read-only update capsule yields to drift, and the vertical sidebar header never overflows', () => {
  const info = { current_version: '0.2.15', latest_version: '0.2.16', update_available: true };
  assert.equal(updateCapsuleHTML({ update_info: info } as PanelSnap, true, false), '', '断线/漂移/版本不一致时必须隐藏远端更新胶囊');
  const closed = updateCapsuleHTML({ update_info: info } as PanelSnap, false, true);
  assert.match(closed, /data-act="upd-toggle"/);
  assert.doesNotMatch(closed, /data-act="link"/);
  const open = updateCapsuleHTML({ update_info: info } as PanelSnap, true, true);
  assert.match(open, /远端 v0\.2\.16 · 本地 v0\.2\.15/);
  assert.match(open, /npm run install:plugin/);
  assert.match(open, /<button type="button" class="text-link" data-act="link" data-url="https:\/\/github\.com\/Blicae\/hufu-AGY\/releases\/tag\/0\.2\.16">Release ↗<\/button>/);
  assert.equal(/<a\s[^>]*href=/i.test(open), false, 'Release 跳转严禁锚点直链');
  assert.equal(updateCapsuleHTML({ update_info: { ...info, latest_version: '0.2.16-evil' } } as PanelSnap, true, true), '', '非严格三段版本号不展示');
  assert.equal(updateCapsuleHTML({ update_info: { ...info, update_available: false } } as PanelSnap, true, true), '');
  assert.equal(updateCapsuleHTML({} as PanelSnap, true, true), '');
  assert.equal(isReleaseUrl('https://github.com/Blicae/hufu-AGY/releases/tag/0.2.16'), true);
  assert.equal(isReleaseUrl('https://evil.example/releases/tag/0.2.16'), false);
  assert.equal(isReleaseUrl('http://github.com/Blicae/hufu-AGY/releases/tag/0.2.16'), false);
  const src = ui('panel.ts'), actions = ui('panel-actions.ts'), css = ui('panel.css');
  assert.match(src, /const updHtml = updateCapsuleHTML\(last, updateOpen, connState === 'ok' && !last\.mcp_drift\?\.stale && !verMismatch\)/, '优先级锁死：断线 > 漂移 > 版本不一致 > 远端更新');
  assert.match(actions, /if \(btn\.closest\('\.upd-pill'\) && !isReleaseUrl\(url\)\) return;/);
  assert.equal(/(?:src|href)=["']https?:/i.test([src, actions, css].join('\n')), false);
  assert.match(routeStagesHTML([], null), /<span class="stage-hover-hint"> · 悬停高亮画板<\/span>/);
  assert.match(css, /\.surface-narrow \.hdr \{[^}]*overflow: hidden;/);
  assert.match(css, /\.surface-narrow \.brand \{[^}]*overflow: hidden;/);
  assert.match(css, /\.surface-narrow \.hdr-right \{[^}]*flex: 1 1 100%;/);
  assert.match(css, /\.surface-narrow \.ov-controls > \.ov-routes \{[^}]*flex-wrap: wrap;/);
  assert.match(css, /\.surface-narrow \.stage-hover-hint \{ display: none; \}/);
  assert.equal(/\.surface-narrow[^{]*#now-clock[^{]*\{[^}]*display: none/.test(css), false, '宽视口竖版不得隐藏当前时钟 #now-clock');
  assert.equal(/\.surface-narrow[^{]*#surface-btn[^{]*\{[^}]*display: none/.test(css), false, '宽视口竖版必须保留切回宽屏按钮');
  const narrowMedia = css.match(/@media \(max-width: 520px\) \{[^]*?\n\}/)?.[0] ?? '';
  assert.match(narrowMedia, /\.hdr \.launch-btn, \.surface-btn/, '真实窄宿主仍隐藏切屏按钮');
});

test('the autopilot pill opens a read-only trace card and the runbook metrics expand in place', () => {
  const trace = [{ seq: 9, ticket_id: 'T-A', event_type: 'merged', label: '自动合入', summary: '已合入', created_at: '2026-12-05T00:10:00.000Z' }, { seq: 8, ticket_id: 'T-B', event_type: 'runbook_auto', label: '值守免打断', summary: 'retry_review', created_at: '2026-12-05T00:09:00.000Z' }];
  const snap = {
    autopilot: { active: false, status: 'partial_parked', pid: 42, started_at: '2026-12-05T00:00:00.000Z', heartbeat_at: new Date().toISOString(), deadline_at: '2026-12-05T01:00:00.000Z', ticket_ids: ['T-A', 'T-B'], merged_count: 1, parked_count: 1, chain_waiting: 2, summary: '本轮战报 [REDACTED_SECRET]' },
    autopilot_trace: trace,
  } as PanelSnap;
  const closed = autopilotChrome(snap, false, true);
  assert.equal(closed.show, true); assert.equal(closed.pop, '');
  assert.match(closed.pill, /自动推进 · 部分泊车/); assert.match(closed.title, /PID 42 · 已合 1\/2 · 串审排队 2 · 泊车 1/);
  const open = autopilotChrome(snap, true, true);
  assert.match(open.pop, /T-A/); assert.match(open.pop, /自动合入/); assert.match(open.pop, /值守免打断/); assert.match(open.pop, /\[REDACTED_SECRET\]/);
  assert.doesNotMatch(open.pop, /<input\b|<textarea\b|<select\b|<form\b|sendMessage/);
  assert.equal(autopilotChrome(snap, true, false).show, false);
  const live = autopilotChrome({ autopilot: { ...snap.autopilot!, active: true, status: 'verifying' } } as PanelSnap, true, true);
  assert.match(live.pill, /终验中/); assert.match(live.pop, /本轮还没有自动推进痕迹/);
  const src = ui('panel.ts');
  assert.match(src, /id="ap-pill"/); assert.match(src, /data-act="ap-pop"/); assert.match(src, /id="ap-pop"/);
  assert.match(src, /apPopOpen && !t\.closest\('#ap-pop, \[data-act="ap-pop"\]'\)/);
  assert.match(src, /act === 'ap-pop'/); assert.match(src, /act === 'rb-tab'/);
  const state = { hostPopOpen: true, wsPopOpen: true, apPopOpen: false, panoramaTicket: null, rbOpen: '', syncChrome() {}, render() {} };
  const click = delegatedClick(state);
  click(new ClickTarget({ act: 'ap-pop' }));
  assert.equal(state.apPopOpen, true); assert.equal(state.hostPopOpen, false); assert.equal(state.wsPopOpen, false);
  click(new ClickTarget());
  assert.equal(state.apPopOpen, false);
  click(new ClickTarget({ act: 'rb-tab', id: 'rules' }));
  assert.equal(state.rbOpen, 'rules');
  click(new ClickTarget({ act: 'rb-tab', id: 'rules' }));
  assert.equal(state.rbOpen, '');
  const overviewHtml = `${overview({ ...snap, plan: { goal: '收复' } } as Snap)}${autopilotBriefHTML(snap)}`;
  assert.match(overviewHtml, /本轮战报/); assert.match(overviewHtml, /自动合入/); assert.match(overviewHtml, /\[REDACTED_SECRET\]/);
  assert.match(src, /autopilotBriefHTML\(s\)/);
  const fromStats = autopilotChrome({ autopilot: snap.autopilot, runbook_stats: { rules_count: 0, auto_hits: 0, pending_candidates: 0, rules: [], recent_hits: [], candidates: [], autopilot_trace: trace } } as PanelSnap, true, true);
  assert.match(fromStats.pop, /自动合入/); assert.match(fromStats.pop, /值守免打断/);
  const policy = policyHTML({ runbook_stats: { rules_count: 1, auto_hits: 0, pending_candidates: 0, rules: [{ id: 'retry', trigger: 'review_error', action: 'retry_review', enabled: true, path_prefixes: ['src/ui'], tags: ['readonly'] }], recent_hits: [], candidates: [] }, terms: { runbook: '值守手册', counsel: '虎符参谋' }, counsel_active: true } as Snap, false, t, false, 'rules');
  assert.match(policy, /data-act="rb-tab" data-id="rules"/); assert.match(policy, /凭据\/安全\/破坏性红线永留人工/); assert.match(policy, /已启用/);
  assert.match(policy, /路径 src\/ui/); assert.match(policy, /标签 readonly/);
  assert.match(policy, /虎符参谋.*默认开启（用户层可设 display\.counsel_active: false 关闭）/);
  const policyOff = policyHTML({ counsel_active: false } as Snap, false, t);
  assert.match(policyOff, /虎符参谋.*已关闭（用户层 display\.counsel_active: false）/);
  assert.doesNotMatch(policy, /<input\b|<textarea\b|<select\b|<form\b|sendMessage/);
});

test('workspace surface locks once bound while global surface and cold-start unbound stay switchable', () => {
  assert.equal(canSwitchWorkspace(true, { unbound: false }, 'ws-a'), true);
  assert.equal(canSwitchWorkspace(false, { unbound: true }, null), true);
  assert.equal(canSwitchWorkspace(false, { unbound: true }, 'ws-c'), false, '冷启动认领在途时立即锁定，防连续切仓');
  assert.equal(canSwitchWorkspace(false, { unbound: false }, null), false);
  const src = ui('panel.ts');
  assert.match(src, /const showWsSwitcher = \(isGlobalSurface && wsList\.length > 1\) \|\| \(Boolean\(last\.unbound\) && !selectedWorkspace && wsList\.length > 0\)/);
  assert.match(src, /已锁定当前工作区（切换多项目请打开左侧栏虎符总看板）/);
  assert.match(src, /if \(claiming && \(!matched \|\| snap\.unbound\)\) selectedWorkspace = null;/, '冷启动认领失败回包后应解除在途锁允许重试');
  const lockedState: Record<string, unknown> = { hostPopOpen: false, wsPopOpen: false, apPopOpen: false, panoramaTicket: null, syncChrome() {}, render() {} };
  const lockedClick = delegatedClick(lockedState);
  lockedState.isGlobalSurface = false;
  lockedState.last = { unbound: false, workspace_id: 'ws-a' };
  lockedClick(new ClickTarget({ act: 'ws-toggle' }));
  assert.equal(lockedState.wsPopOpen, false, '工作区侧栏绑定后点击 ws-toggle 不得展开切仓菜单');
  lockedState.last = { unbound: true };
  lockedState.selectedWorkspace = null;
  lockedClick(new ClickTarget({ act: 'ws-toggle' }));
  assert.equal(lockedState.wsPopOpen, true, '冷启动 unbound 态允许一次性认领');
  lockedState.wsPopOpen = false;
  lockedState.selectedWorkspace = 'ws-c';
  lockedClick(new ClickTarget({ act: 'ws-toggle' }));
  assert.equal(lockedState.wsPopOpen, false, '冷启动认领在途时点击 ws-toggle 必须拦截');
  let polled = 0;
  const baseCtx = {
    last: { unbound: false, workspace_id: 'ws-a' } as PanelSnap,
    isGlobalSurface: false,
    selectedWorkspace: 'ws-a' as string | null,
    wsPopOpen: true,
    docPreview: { title: 'keep', text: 'x' },
    docSeq: 1,
    syncChrome() {},
    async poll() { polled += 1; },
  } as unknown as PanelActionContext;
  dispatchPanelAction('ws-pick', { dataset: { ws: 'ws-b' } } as unknown as HTMLElement, baseCtx);
  assert.equal(baseCtx.selectedWorkspace, 'ws-a', '工作区侧栏绑定后 ws-pick 不得切仓');
  assert.equal(baseCtx.wsPopOpen, false);
  assert.equal(polled, 0);
  baseCtx.isGlobalSurface = true;
  dispatchPanelAction('ws-pick', { dataset: { ws: 'ws-b' } } as unknown as HTMLElement, baseCtx);
  assert.equal(baseCtx.selectedWorkspace, 'ws-b', '全局总看板允许 ws-pick 跨仓切换');
  assert.equal(polled, 1);
  baseCtx.isGlobalSurface = false;
  baseCtx.last = { unbound: true };
  baseCtx.selectedWorkspace = null;
  dispatchPanelAction('ws-pick', { dataset: { ws: 'ws-c' } } as unknown as HTMLElement, baseCtx);
  assert.equal(baseCtx.selectedWorkspace, 'ws-c', '冷启动 unbound 态允许首次 ws-pick 一次性认领');
  assert.equal(polled, 2);
  dispatchPanelAction('ws-pick', { dataset: { ws: 'ws-d' } } as unknown as HTMLElement, baseCtx);
  assert.equal(baseCtx.selectedWorkspace, 'ws-c', '回包前连续第二次 ws-pick 不得覆盖首次认领');
  assert.equal(polled, 2);
});

test('readonly UI sources keep sendMessage and form controls out of every panel module', () => {
  const uiSrc = ['panel.ts', 'panel-actions.ts', 'panel.css', 'views.ts', 'views-tabs.ts', 'panorama.ts', 'wizard.ts'].map((file) => ui(file)).join('\n');
  assert.equal(/<textarea/i.test(uiSrc), false);
  assert.equal(/<input\b/i.test(uiSrc), false);
  assert.equal(/<select\b/i.test(uiSrc), false);
  assert.equal(uiSrc.includes('sendMessage'), false);
  for (const banned of [/backdrop-filter/i, /radial-gradient/i, /\bdrawer-bg\b/i, /AudioContext/]) assert.doesNotMatch(uiSrc, banned);
  for (const banned of ['hufu_ui_approve_merge', 'hufu_ui_gc_worktree', 'hufu_ui_decide_card', 'hufu_ui_set_config']) {
    assert.equal(uiSrc.includes(banned), false, banned);
  }
  assert.doesNotMatch(ui('panel-actions.ts'), /callServerTool|hufu_submit|hufu_set_campaign/);
});
