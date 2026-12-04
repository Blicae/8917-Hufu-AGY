import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openCtx, snapshot } from '../src/mcp-snapshot.ts';
import type { DispatchRecord, TicketRecord } from '../src/types.ts';
import { createPanorama, overviewControls, panoramaHTML, streamsOf } from '../src/ui/panorama.ts';
import { boardHTML, canonExecBadge, isArchivedRow, overviewHTML, rowsOf, translate, visibleBulletinsOf, type Snap } from '../src/ui/views.ts';
import { planHTML, policyHTML, routeStagesHTML, runtimeHTML, scoreHTML } from '../src/ui/views-tabs.ts';
import { copyLaunchCommand, createWizardState, launchCommand, planDocumentText, wizardHTML } from '../src/ui/wizard.ts';

const t = (key: string) => translate('zh', key);
const renderOverview = (snap: Snap, streamId: string | null = null, canLink = false) => overviewHTML(snap, rowsOf(snap), {
  lang: 'zh', t, showDone: false, guardPinned: false, debtOpen: false, briefOpen: false, showRel: false,
  openTasks: new Set(), docButtons: '', todayLabel: '今日推进', controls: '', panorama: null, streamId,
  taskDetailHTML: () => '', canLink,
});

test('merged tickets stay visible until the next local midnight', () => {
  const now = new Date(2026, 11, 2, 12).getTime();
  const midnight = new Date(2026, 11, 2).getTime();
  const snap: Snap = { done: [
    { id: 'today', state: 'merged', updated_at: new Date(midnight).toISOString() },
    { id: 'yesterday', state: 'merged', updated_at: new Date(midnight - 1).toISOString() },
    { id: 'stopped', state: 'stopped', updated_at: new Date(midnight).toISOString() },
  ] };
  const rows = rowsOf(snap);
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.id, isArchivedRow(row, now)])), {
    today: false, yesterday: true, stopped: true,
  });
});

test('selecting a fully archived stream shows its tickets without opening global history', () => {
  const snap: Snap = { done: [
    { id: 'T-1', title: '合入后的路线工单', state: 'merged', stream_id: 'panel', updated_at: '2020-01-01T00:00:00Z' },
    { id: 'T-2', state: 'stopped', stream_id: 'api' },
  ] };
  assert.doesNotMatch(renderOverview(snap), /data-task-id="T-1"/);
  const html = renderOverview(snap, 'panel');
  assert.match(html, /data-task-id="T-1"/);
  assert.doesNotMatch(html, /data-task-id="T-2"|今日已合 1|已折叠完结/);
});

test('overview controls show stream counts and only offer history when available', () => {
  const streams = [{ id: 'panel', label: '面板<&', total: 4, merged: 3 }, { id: 'api', label: 'API' }];
  const controls = overviewControls(streams, 'panel', 'zh');
  assert.match(controls, /面板&lt;&amp; 3\/4/);
  assert.match(controls, /API 0\/0/);
  assert.doesNotMatch(controls, /pan-history|pan-toolbar|全览适应|聚焦活跃波|缩放|加高画布/);
  assert.match(overviewControls(streams, null, 'zh', false, 43), /历史 \(\+43\)/);
  assert.match(overviewControls(streams, null, 'zh', true), /仅当前计划/);
});

test('panorama camera attaches drag and wheel listeners without hover jump and cleans up on unmount', () => {
  const added: string[] = [];
  let aborted = false;
  const stage = { dataset: { w: '720', h: '260' }, offsetWidth: 720, offsetHeight: 260, style: { transform: '' }, classList: { toggle: () => {} }, querySelectorAll: () => [] };
  const viewport = {
    clientWidth: 800, clientHeight: 500, parentElement: null,
    querySelector: (sel: string) => (sel === '.pan-stage' ? stage : null),
    addEventListener: (ev: string, _fn: unknown, opts?: { signal?: AbortSignal }) => {
      added.push(ev);
      opts?.signal?.addEventListener('abort', () => { aborted = true; });
    },
  } as unknown as HTMLElement;
  const camera = createPanorama();
  camera.mount(viewport);
  assert.ok(added.includes('pointerdown') && added.includes('pointermove') && added.includes('wheel'));
  assert.equal(added.includes('pointerover'), false);
  assert.match(stage.style.transform, /translate3d\(/);
  camera.mount(null);
  assert.equal(aborted, true);
});

test('overview shows workload totals and a safely linkable milestone binding', () => {
  const snap: Snap = {
    today_workload: { merged_tickets: 3, dispatches: 7, input_tokens: 120, output_tokens: 40 },
    detected_tracker: { kind: 'github', project: 'example/panel' },
    plan: { goal: '面板修复', tracker_binding: { mode: 'bound_plan', milestone: '0.2.13', milestone_url: 'https://example.com/milestone/13?x=1&y=2' } },
  };
  const html = renderOverview(snap, null, true);
  assert.match(html, /今日工作量.*已合 3.*模型调用 7.*Token 入 120 \/ 出 40/);
  assert.match(html, /data-act="link" data-url="https:\/\/example.com\/milestone\/13\?x=1&amp;y=2">GitHub · example\/panel · Milestone 0\.2\.13/);
  const binding = snap.plan!.tracker_binding!;
  assert.doesNotMatch(renderOverview(snap), /data-act="link"/);
  binding.milestone_url = 'javascript:alert(1)';
  assert.doesNotMatch(renderOverview(snap, null, true), /data-act="link"|javascript:/);
  binding.mode = 'local_only';
  assert.match(renderOverview(snap, null, true), /仅本地/);
});

test('legacy snapshots count today’s merged rows and deduplicate model dispatch usage', () => {
  const today = new Date().toISOString();
  const entry = { ticket_id: 'T-1', host: 'local', executor: 'codex', level: 'info' as const, text: '编码完成' };
  const snap: Snap = {
    done: [{ id: 'T-1', state: 'merged', updated_at: today }, { id: 'T-2', state: 'merged', updated_at: '2020-01-01T00:00:00Z' }],
    scorecard: [{ key: 'live', label: '今日', live: true, avg: 90, runs: 2, first_pass: 100, models: [] }],
    bulletin: [
      { ...entry, seq: 4, ts: today, role: 'impl', dispatch_id: 'd1' },
      { ...entry, seq: 3, ts: today, role: 'impl', dispatch_id: 'd1', input_tokens: 70, output_tokens: 20 },
      { ...entry, seq: 2, ts: today, role: 'impl', dispatch_id: 'd1', input_tokens: 70, output_tokens: 20 },
      { ...entry, seq: 1, ts: '2020-01-01T00:00:00Z', role: 'review', dispatch_id: 'old', input_tokens: 500 },
    ],
    bulletin_total: 350,
  };
  const rows = rowsOf(snap);
  assert.match(renderOverview(snap), /今日工作量.*已合 1.*模型调用 2.*Token 入 70 \/ 出 20/);
  assert.match(boardHTML(snap, rows, {
    lang: 'zh', t, boardTicket: null, boardView: 'digest', boardFilter: 'all', boardLimit: 40, showDone: false,
    openMs: new Set(), openStream: new Set(), feed: visibleBulletinsOf(snap, rows, false), emptyDigestMsg: '',
  }), /今日 3 条 · 当前窗口加载 4 条（累计 350 条）/);
});

test('poll, ticket details and documents remember the workspace and tool input leaves it unlocked', () => {
  const src = readFileSync(new URL('../src/ui/panel.ts', import.meta.url), 'utf8');
  assert.match(src, /if \(!snap\.unbound && snap\.workspace_id\) lastWorkspaceId = snap\.workspace_id/);
  for (const method of ['poll', 'loadDetail', 'openDoc']) {
    const body = src.match(new RegExp(`async function ${method}\\([^]*?\\n\\}`))?.[0] ?? '';
    assert.match(body, /const activeWs = selectedWorkspace \|\| lastWorkspaceId \|\| ''/);
    assert.match(body, /workspace: activeWs|args\.workspace = activeWs/);
  }
  assert.doesNotMatch(src.match(/app\.ontoolinput =[^]*?\n  };/)?.[0] ?? '', /lockedByConversation|selectedWorkspace\s*=/);
  assert.match(src, /if \(s && !s\.unbound && s\.workspace_id && inputHadCwd\) selectedWorkspace = s\.workspace_id/);
  assert.match(src, /accept\(matched \? snap : \{\s*unbound: true/);
  assert.match(src, /const bLen = bulletinTodayOf\(last\)/);
});

test('wide panorama and 428px sidebar share five read-only tabs and a surface switch', () => {
  const src = readFileSync(new URL('../src/ui/panel.ts', import.meta.url), 'utf8');
  assert.match(src, /id="canvas-pane"/);
  assert.match(src, /id="side-drawer"/);
  assert.match(src, /data-act="surface-toggle"/);
  assert.match(src, /data-act="drawer-toggle"/);
  assert.match(src, /id="now-clock"/);
  for (const tab of [0, 1, 2, 3, 4]) assert.match(src, new RegExp(`data-tab="${tab}"`));
  for (const label of ['总览', '计划书', '战报', '评分', '策略']) assert.match(src, new RegExp(label));
});

test('runtime overview uses V16 crystal cells, omits unstable host/quota cards, and renders STAGE HUD routes', () => {
  const snap: Snap = {
    flying: [{ id: 'T-RUN', title: '本机编码', state: 'running', host: 'local' }, { id: 'T-REV', title: '远端审校', state: 'reviewing', host: 'builder' }],
    done: [{ id: 'T-OK', title: '已合任务', state: 'merged', host: 'local' }],
    slots: [{ id: 'std-feature-dual', label: '标准特性双审', summary: '双审', review_mode: 'dual', max_parallel: 4, overflow_to_ssh: true }],
    telemetry: { source: 'builtin-orca', stale: false, checked_at: '2026-12-02T00:00:00Z', pools: { local: { pool: 'local', decision: 'ok', used_pct: 42, cap_pct: 80, hours_to_reset: 2 } } },
  };
  const rows = rowsOf(snap);
  const html = runtimeHTML(snap, rows, { lang: 'zh', openTasks: new Set(), taskDetailHTML: () => '', streamId: null });
  const routes = routeStagesHTML(rows, null);
  for (const label of ['任务进度', '运行中任务', '本机 2', '远端 1']) assert.match(html, new RegExp(label));
  assert.doesNotMatch(html, /战果消除|COMBO|实时在飞监视器|算力集群|执行主机与并发|外部额度池|>Orca</);
  assert.match(html, /class="dual-cell host-local"/);
  assert.match(html, /class="dual-cell host-remote"/);
  assert.match(html, /data-act="progress-ticket" data-id="T-RUN" data-hover-ticket="T-RUN"/);
  assert.match(html, /data-act="detail" data-id="T-RUN"/);
  assert.doesNotMatch(html, /data-act="ov-stream"/);
  assert.match(routes, /路线推进/);
  assert.match(routes, /camp-stage-card/);
  assert.match(routes, /stage-wave-nodes/);
  assert.match(routes, /data-act="ov-stream"/);
});

test('V16 free-drag sandbox renders wave chassis, borderless war-tiles, inline expansion and DAG wires', () => {
  const snap: Snap = { flying: [
    { id: 'T-2', title: '对照<&', stream_id: 'alpha', state: 'running', wave: 4, executor: 'codex', depends_on: ['T-1'] },
    { id: 'T-3', stream_id: 'alpha', state: 'reviewing', wave: 4 },
    { id: 'T-1', stream_id: 'beta', state: 'queued', wave: 2 },
  ] };
  const streams = [{ id: 'alpha', label: '甲线', merged: 1, total: 3 }, { id: 'beta', label: '乙线', merged: 0, total: 1 }];
  const html = panoramaHTML(snap, rowsOf(snap), streams, null, 'T-2', 'zh');
  assert.match(html, /data-wave-key="W2"[\s\S]*第二波[\s\S]*data-wave-key="W4"[\s\S]*第四波/);
  assert.match(html, /甲线/);
  assert.match(html, /class="war-tile [^"]*is-open" data-card-id="T-2"[^>]*aria-expanded="true"/);
  assert.match(html, /class="acc open"[\s\S]*class="wt-detail"/);
  assert.match(html, /class="wt-id">T-2<\/span>.*codex.*对照&lt;&amp;/s);
  assert.match(html, /<svg class="conduit-svg pan-wires"/);
  assert.match(html, /class="pan-wire dep [^"]*wire-hi" data-from="T-1" data-to="T-2"/);
  assert.match(html, /class="cam-ctrl pan-hud"[^>]*>.*data-act="pan-fit".*data-act="pan-focus-active".*data-act="pan-zoom-in"/s);
  assert.match(html, /Plan → Stream → Wave → Ticket/);
  assert.doesNotMatch(html, /<input\b|<select\b|<textarea\b|<form\b/);
  assert.doesNotMatch(panoramaHTML(snap, rowsOf(snap), streams, 'beta', undefined, 'zh'), /data-wave-key="W4"|T-2|甲线/);
});

test('428px layout hides canvas while wide mode expands V16 war-tiles in place with lineage highlight', () => {
  const css = readFileSync(new URL('../src/ui/panel.css', import.meta.url), 'utf8');
  const src = readFileSync(new URL('../src/ui/panel.ts', import.meta.url), 'utf8');
  assert.match(css, /\.surface-narrow \.canvas-pane, \.surface-narrow \.drawer-ear \{[^}]*display: none !important;[^}]*width: 0;/);
  assert.match(css, /\.side-drawer \{[^}]*width: 100%;[^}]*max-width: 100%;/);
  assert.match(css, /\.pan-viewport \{[^}]*cursor: grab;/);
  assert.match(css, /\.pan-wires \{[^}]*pointer-events: none;/);
  assert.match(css, /\.war-tile \{[^}]*border:\s*1px solid var\(--border\);/);
  assert.match(css, /body\.hovering-deps \.war-tile:not\(\.dep-related\) \{[^}]*opacity:\s*\.34/);
  assert.doesNotMatch(css, /\.pan-toolbar/);
  const canvas = src.match(/function canvasHTML\([^]*?\n\}/)?.[0] ?? '';
  assert.doesNotMatch(canvas, /panoramaDetailHTML/);
  assert.match(canvas, /expanded:\s*expandedCards/);
  assert.match(src, /routes:\s*routeStagesHTML\(scoped, streamId, s\.plan\?\.streams\)/);
  assert.match(src, /function jumpToCanvasTicket/);
  assert.match(src, /panCtrl\.highlightDeps/);
  assert.match(src, /id="doc-root"/);
  assert.match(src, /docRootEl\.innerHTML = nextDoc/);
  assert.doesNotMatch(src.match(/function viewHTML\([^]*?\n\}/)?.[0] ?? '', /body \+ docPreviewHTML/);
});

test('unchanged document previews survive polling renders without DOM replacement', () => {
  const src = readFileSync(new URL('../src/ui/panel.ts', import.meta.url), 'utf8');
  const render = src.match(/function render\(\): void \{[^]*?\n\}/)?.[0] ?? '';
  assert.match(src, /lastDocHtml/);
  assert.match(render, /const nextDoc = docPreviewHTML\(\)/);
  assert.match(render, /if \(nextDoc !== lastDocHtml\)/);
  assert.doesNotMatch(render, /docRootEl\.innerHTML = docPreviewHTML\(\)/);
  assert.match(render, /if \(nextCanvas !== lastCanvasHtml\)/);
});

test('runtime overview keeps golden templates and unstable host capacity panels out of overview', () => {
  const snap: Snap = {
    flying: [{ id: 'T-ONE', title: '唯一在飞任务', state: 'running', host: 'local' }],
    slots: [
      { id: 'slot-a', label: '插槽甲', summary: '', review_mode: 'dual', max_parallel: 4 },
      { id: 'slot-b', label: '插槽乙', summary: '', review_mode: 'single', max_parallel: 2 },
    ],
  };
  const html = runtimeHTML(snap, rowsOf(snap), { lang: 'zh', openTasks: new Set(), taskDetailHTML: () => '', streamId: null });
  assert.doesNotMatch(html, /capacity-slot|执行主机与并发|外部额度池|插槽甲|插槽乙/);
  assert.match(html, /class="dual-cell host-local"/);
  assert.match(html, /本机 1/);
  assert.match(html, /1 执行中/);
});

test('route policy never infers rescue tiers from list position or a session pin', () => {
  const html = policyHTML({
    executors: { coding: ['exec-a', 'exec-b', 'exec-c'], review: [] },
    policy: { coding_pin: 'exec-b' },
  }, false, t);
  const tags = [...html.matchAll(/<span class="rc-tag">([^<]*)<\/span>/g)].map((match) => match[1]);
  assert.deepEqual(tags, ['黄金插槽 · 会话置顶', '动态路由候选', '动态路由候选']);
  assert.doesNotMatch(tags.join(''), /主力注水|溢位补位|压轴救场/);
});

test('executor score aggregation weights net interception across every model version', () => {
  const model = (id: string, runs: number, net: number | undefined) => ({
    id, executor: 'shared-exec', role: '编码', score: 80, delta: 0, rel: 28, low_rev: 20, quality: 20, eff: 12,
    runs, rework: 0, avg_dur_s: 60, first_pass_rate: 100, pass_k3: 100, net_intercept_rate: net,
  });
  const snap: Snap = { scorecard: [{ key: 'live', label: '今日', live: true, avg: 80, runs: 4, first_pass: 100, models: [model('v1', 1, 0), model('v2', 3, 100)] }] };
  const html = scoreHTML(snap, [], { lang: 'zh', t, scoreMode: 'executor', showLegacy: false, scoreKey: null, scoreHost: 'all', openDims: new Set() });
  assert.match(html, /完成 4 次 · 首过 100% · 净拦截 75%/);
  assert.doesNotMatch(html, /完成 4 次[^<]*净拦截 —/);
});

test('30-second wizard is button-only and copies a command derived from slots, capsules and pools', () => {
  const snap: Snap = {
    plan: { goal: '完成只读面板', doc: '.hufu/plans/panel.md' },
    slots: [{ id: 'std-feature-dual', label: '标准特性双审', summary: '常规特性', review_mode: 'dual', max_parallel: 4, overflow_to_ssh: true }],
    capsules: [{ capsule_id: 'orchestrator-panel', stack_bucket: 'orchestrator', summary: '先划分互不重叠写集', bytes: 32, updated_at: '2026-12-02T00:00:00Z' }],
  };
  const state = createWizardState();
  state.open = true;
  state.step = 3;
  state.slotId = 'std-feature-dual';
  state.capsuleIds = ['orchestrator-panel'];
  state.pool = 'local';
  const html = wizardHTML(snap, state);
  assert.match(html, /30 秒三步发车/);
  assert.match(html, /① 选编排模板/);
  assert.match(html, /② 经验规则摘要/);
  assert.match(html, /③ 选本机或远端算力池/);
  assert.match(html, /<button[^>]+data-act="wizard-copy"[^>]*>一键复制立项口令<\/button>/);
  assert.doesNotMatch(html, /<(?:input|select|textarea)\b/i);
  const command = launchCommand(snap, state);
  assert.match(command, /std-feature-dual/);
  assert.match(command, /orchestrator-panel/);
  assert.match(command, /本机/);
  assert.match(planHTML(snap), /data-act="plan-preview"/);
});

test('wizard refuses stale or missing slots instead of copying fallback orchestration constraints', () => {
  const state = { ...createWizardState(), open: true, step: 3 as const, pool: 'local' };
  const unbound: Snap = { unbound: true, slots: [] };
  assert.equal(launchCommand(unbound, state), '');
  let html = wizardHTML(unbound, state);
  assert.match(html, /<button[^>]+data-act="wizard-copy"[^>]+disabled/);
  assert.doesNotMatch(html, /待选择|最大并行 1|SSH 溢出 关闭/);
  state.slotId = 'removed-slot';
  const current: Snap = { slots: [{ id: 'current-slot', label: '当前插槽', summary: '', review_mode: 'single', max_parallel: 2 }] };
  assert.equal(launchCommand(current, state), '');
  html = wizardHTML(current, state);
  assert.match(html, /data-act="wizard-copy"[^>]+disabled/);
  state.slotId = 'current-slot';
  assert.match(launchCommand(current, state), /最大并行 2/);
  assert.doesNotMatch(wizardHTML(current, state), /data-act="wizard-copy"[^>]+disabled/);
});

test('wizard clipboard writes only the fully validated generated command', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let copied = '';
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (text: string) => { copied = text; } } } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'navigator', original); else Reflect.deleteProperty(globalThis, 'navigator'); });
  const state = { ...createWizardState(), slotId: 'slot-a', pool: 'local' };
  const snap: Snap = { slots: [{ id: 'slot-a', label: '插槽甲', summary: '', review_mode: 'single', max_parallel: 2 }] };
  assert.match(await copyLaunchCommand(''), /请先选择/);
  assert.equal(copied, '');
  const command = launchCommand(snap, state);
  assert.match(await copyLaunchCommand(command), /已复制/);
  assert.equal(copied, command);
  assert.match(copied, /本口令不会由看板自动执行/);
});

test('V16 UI sources keep static hygiene and never add write tools or simulation controls', () => {
  const files = ['panel.ts', 'panel.css', 'panorama.ts', 'views.ts', 'views-board.ts', 'views-tabs.ts', 'wizard.ts'];
  const source = files.map((file) => readFileSync(new URL(`../src/ui/${file}`, import.meta.url), 'utf8')).join('\n');
  for (const banned of [/backdrop-filter/i, /radial-gradient/i, /\bdrawer-bg\b/i, /<input\b/i, /<select\b/i, /<textarea\b/i, /AudioContext/, /sendMessage/]) {
    assert.doesNotMatch(source, banned);
  }
  const wizard = readFileSync(new URL('../src/ui/wizard.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(wizard, /callServerTool|hufu_submit|hufu_set_campaign/);
  const css = readFileSync(new URL('../src/ui/panel.css', import.meta.url), 'utf8');
  for (const color of ['#131210', '#F4F1EA', '#62A8CE', '#E58E3C', '#A280E0']) assert.match(css, new RegExp(color, 'i'));
});

const BASE = 'a'.repeat(40);
const EXEC = 'alpha-exec';
const MODEL = 'alpha-v3-preview';

function ticket(overrides: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 'T-1', title: '测试票据', state: 'running', revision: 1, host: 'local', worktree: '/test/worktree',
    branch: 'test/domain', target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: null,
    author_family: 'alpha', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: '2026-12-02T03:00:00.000Z', ...overrides,
  };
}
function dispatch(overrides: Partial<DispatchRecord> = {}): DispatchRecord {
  return {
    dispatch_id: 'D-1', ticket_id: 'T-1', revision: 1, role: 'impl', executor: EXEC, family: 'alpha', host: 'local',
    state: 'done', remote_handle: null, exit_code: 0, error_code: null, retry_after_at: null,
    receipt_path: '/test/receipt.json', created_at: '2026-12-02T03:00:00.000Z', finished_at: '2026-12-02T03:05:00.000Z',
    model_version: MODEL, thinking: 'high', ...overrides,
  };
}
function isolate(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hufu-badge-'));
  const dbPath = path.join(dir, 'hufu.sqlite');
  const env = { HUFU_DB_PATH: dbPath, HUFU_USER_CONFIG: path.join(dir, 'absent-user.json') };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const c = openCtx(dir, 'test');
  t.after(() => { c.store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  return c;
}

test('revision gap keeps the latest impl executor instead of the bare author family', (t) => {
  const c = isolate(t);
  c.store.putTicket(ticket({ id: 'T-GAP', revision: 2, state: 'running', branch: 'test/gap' }));
  c.store.insertDispatch(dispatch({ dispatch_id: 'D-OLD', ticket_id: 'T-GAP', revision: 1, executor: 'other-exec', model_version: 'old' }));
  c.store.insertDispatch(dispatch({ dispatch_id: 'D-IMPL', ticket_id: 'T-GAP', revision: 1 }));
  c.store.insertDispatch(dispatch({ dispatch_id: 'D-REV', ticket_id: 'T-GAP', revision: 2, role: 'review', executor: 'codex', model_version: null, thinking: null }));
  c.store.audit('T-GAP', 'retry_impl', 'gap');
  const s = snapshot(c);
  const flying = s.flying.find((row) => row.id === 'T-GAP');
  const track = s.tracks.find((row) => row.active_id === 'T-GAP');
  const bulletin = s.bulletin.find((row) => row.ticket_id === 'T-GAP' && row.dispatch_id == null);
  assert.equal(flying?.executor, EXEC);
  assert.equal(track?.executor, EXEC);
  assert.equal(bulletin?.executor, EXEC);
  assert.notEqual(flying?.executor, 'alpha');
  assert.equal(flying?.model_version, MODEL);
  assert.equal(track?.model_version, MODEL);
});

test('capsule digests use validated active and draft patches without exposing key files', (t) => {
  const c = isolate(t), rootDir = mkdtempSync(path.join(os.tmpdir(), 'hufu-digest-'));
  const previous = process.env.HUFU_CAPSULES_DIR;
  process.env.HUFU_CAPSULES_DIR = rootDir;
  t.after(() => {
    if (previous === undefined) delete process.env.HUFU_CAPSULES_DIR; else process.env.HUFU_CAPSULES_DIR = previous;
    rmSync(rootDir, { recursive: true, force: true });
  });
  const capsule = (id: string, status: 'active' | 'draft', hint: string, rule: string, last = new Date().toISOString()) => ({
    capsule_id: id, schema_version: 1, scope: 'worker', stack_bucket: 'general', status,
    match: { engines: [], platforms: [], file_globs: [], error_regex: '', excludes: [] },
    patch: { coder_hint: hint, reviewer_rule: rule, verify_guard_regex: '' },
    fitness: { confidence: 0.8, verified_saves: 2, false_alarms: 0, last_verified_at: last, dep_major: null }, provenance_chain: [],
  });
  const fsWrite = (file: string, value: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  };
  fsWrite(path.join(rootDir, 'attestation-key.json'), { private_key: 'must-not-appear' });
  fsWrite(path.join(rootDir, 'cap-active.json'), capsule('cap-active', 'active', '有效编码摘要', '有效审查摘要'));
  fsWrite(path.join(rootDir, 'cap-stale.json'), capsule('cap-stale', 'active', '过期摘要', '', '2020-01-01T00:00:00.000Z'));
  fsWrite(path.join(rootDir, 'drafts', 'cap-draft.json'), capsule('cap-draft', 'draft', '', '有效草稿摘要'));
  const tripped = capsule('cap-tripped', 'active', '熔断摘要', '');
  tripped.fitness.verified_saves = 0;
  tripped.fitness.false_alarms = 10;
  fsWrite(path.join(rootDir, 'cap-tripped.json'), tripped);
  const digests = snapshot(c).capsules;
  assert.deepEqual(digests.map((row) => row.capsule_id).sort(), ['cap-active', 'cap-draft', 'cap-stale', 'cap-tripped']);
  assert.equal(digests.find((row) => row.capsule_id === 'cap-active')?.summary, '有效编码摘要');
  assert.equal(digests.find((row) => row.capsule_id === 'cap-draft')?.summary, '有效草稿摘要');
  assert.equal(digests.find((row) => row.capsule_id === 'cap-stale')?.status, 'stale');
  assert.equal(digests.find((row) => row.capsule_id === 'cap-tripped')?.status, 'tripped');
  assert.doesNotMatch(JSON.stringify(digests), /attestation-key|must-not-appear/);
});

test('a new ticket does not leak a bare author family into the executor field', (t) => {
  const c = isolate(t);
  c.store.putTicket(ticket({ id: 'T-NEW', state: 'queued', branch: 'test/new', author_family: 'alpha' }));
  c.store.putTicket(ticket({ id: 'T-KNOWN', state: 'queued', branch: 'test/known', author_family: 'codex' }));
  c.store.audit('T-NEW', 'retry_impl', 'fresh');
  const s = snapshot(c);
  assert.equal(s.flying.find((row) => row.id === 'T-NEW')?.executor, null);
  assert.equal(s.tracks.find((row) => row.active_id === 'T-NEW')?.executor, null);
  assert.equal(s.bulletin.find((row) => row.ticket_id === 'T-NEW' && row.dispatch_id == null)?.executor, '');
  assert.equal(s.flying.find((row) => row.id === 'T-KNOWN')?.executor, 'codex');
});

test('overview chips aggregate one canonical executor across coding and review rows', () => {
  assert.equal(canonExecBadge(` ${EXEC} `), EXEC);
  const now = new Date().toISOString();
  const snap: Snap = { flying: [
    { id: 'T-RUN', title: '编码中', state: 'running', executor: EXEC, updated_at: now },
    { id: 'T-REV', title: '审查中', state: 'reviewing', executor: ` ${EXEC} `, model_version: MODEL, thinking: 'high', updated_at: now },
  ] };
  const html = renderOverview(snap);
  assert.match(html, new RegExp(`${EXEC} ×2`));
  assert.equal((html.match(/class="grp-cli"/g) ?? []).length, 1);
  assert.equal((html.match(new RegExp(`<span>${EXEC}</span>`, 'g')) ?? []).length, 2);
  assert.doesNotMatch(html, /alpha-v3-preview/);
});

test('overview chips keep every concurrent executor past the old three-chip cap', () => {
  const now = new Date().toISOString();
  const execs = ['claude', 'codex', 'gemini', 'grok'] as const;
  const flying = execs.map((executor, i) => ({
    id: `T-${executor}`, title: `${executor} 票`, state: i === 3 ? 'reviewing' : 'running', executor,
    branch: `feat/${executor}`, updated_at: now,
    ...(i === 3 ? { model_version: 'grok-4', thinking: 'high' } : {}),
  }));
  flying.push({ id: 'T-GROK-2', title: 'grok 第二张', state: 'running', executor: 'grok', branch: 'feat/grok-2', updated_at: now });
  const html = renderOverview({ flying });
  assert.equal((html.match(/class="grp-cli"/g) ?? []).length, execs.length);
  assert.equal((html.match(/class="cli-chip"/g) ?? []).length, flying.length);
  for (const executor of execs) {
    assert.match(html, new RegExp(`class="grp-cli">[\\s\\S]*?${executor}(?: ×\\d+)?</span>`));
    assert.match(html, new RegExp(`<span>${executor}</span>`));
  }
  assert.match(html, /grok ×2/);
  assert.doesNotMatch(html, /grok-4/);
});

test('ssh host executor telemetry pools reach the snapshot', (t) => {
  const c = isolate(t);
  const host = 'box-a';
  c.targetHost = host;
  c.cfg.runner.target_host = host;
  c.cfg.runner.coding_executors = [EXEC];
  c.cfg.runner.executors = { [EXEC]: { command: 'pi', telemetry_pool: 'local-pool', model: 'local-model', thinking: 'low' } };
  c.cfg.runner.ssh_hosts = { [host]: { ssh_host: 'compute.example', executors: { [EXEC]: { command: 'pi', telemetry_pool: 'ssh-pool', model: MODEL, thinking: 'high' } } } };
  c.store.putTicket(ticket({ id: 'T-SSH', host, state: 'running', branch: 'test/ssh', author_family: 'minimax' }));
  c.store.insertDispatch(dispatch({ dispatch_id: 'D-SSH', ticket_id: 'T-SSH', host, model_version: null, thinking: null }));
  const s = snapshot(c);
  assert.equal(s.executors.pools[EXEC], 'ssh-pool');
  assert.equal(s.flying.find((row) => row.id === 'T-SSH')?.executor, EXEC);
  assert.equal(s.flying.find((row) => row.id === 'T-SSH')?.model_version, MODEL);
  assert.equal(s.flying.find((row) => row.id === 'T-SSH')?.thinking, 'high');
});

test('multi-campaign snapshots render one zone box per campaign with cid-prefixed wave keys and cross-box columns', () => {
  const snap: Snap = {
    campaigns: [
      { id: 'A', status: 'active', plan: { goal: '甲战役目标' }, doc_path: '.hufu/plans/A.md' },
      { id: 'B', status: 'active', plan: { goal: '乙战役目标' } },
      { id: 'C', status: 'active', plan: { goal: '丙战役目标' } },
    ],
    flying: [
      { id: 'A-1', title: '甲一', state: 'running', wave: 1, campaign_id: 'A', stream_id: 'alpha' },
      { id: 'B-1', title: '乙一', state: 'queued', wave: 1, campaign_id: 'B', stream_id: 'beta' },
      { id: 'C-1', title: '丙一', state: 'queued', wave: 1, campaign_id: 'C', stream_id: 'alpha', depends_on: ['A-1', 'B-1'] },
      { id: 'ORPHAN', title: '无归属在途', state: 'running', wave: 2 },
    ],
  };
  const rows = rowsOf(snap);
  const html = panoramaHTML(snap, rows, streamsOf(snap, rows), null, undefined, 'zh');
  assert.equal((html.match(/class="camp-zone-box/g) ?? []).length, 4, '三个战役 + 无归属在途各一个外框');
  assert.match(html, /data-cid="A" data-col="0"/);
  assert.match(html, /data-cid="B" data-col="0"/);
  assert.match(html, /data-cid="C" data-col="1"/, '跨框合流战役必须右移一列');
  assert.match(html, /data-wave-key="A:W1"/);
  assert.match(html, /data-wave-key="B:W1"/);
  assert.match(html, /data-wave-key="C:W1"/);
  const keys = [...html.matchAll(/class="wave-chassis[^"]*" data-wave-key="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(keys.length, 4);
  assert.equal(new Set(keys).size, keys.length, 'A/B/C 各有 W1 也互不串扰');
  assert.match(html, /data-wave-key="W2" data-cid=""/, '无归属孤儿票保持旧键，向下兼容');
  assert.match(html, /data-card-id="ORPHAN"/, '无归属在途孤儿票仍可见');
  assert.match(html, /class="pan-wire dep [^"]*" data-from="A-1" data-to="C-1"/, '跨框依赖连线');
  assert.match(html, /class="camp-switch"/);
  assert.match(html, /data-act="camp-all"/);
  assert.match(html, /data-act="camp-pick" data-cid="C" data-hover-campaign="C"/);
  assert.match(html, /data-act="plan-doc" data-cid="A"/, '画板计划书按战役读盘');
  assert.doesNotMatch(html, /<input\b|<select\b|<textarea\b|<form\b/);
});

test('campaign columns follow the longest upstream path and terminate on dependency cycles', () => {
  const chain: Snap = {
    campaigns: [{ id: 'A' }, { id: 'B' }, { id: 'C' }, { id: 'D' }],
    flying: [
      { id: 'A-1', state: 'queued', wave: 1, campaign_id: 'A' },
      { id: 'B-1', state: 'queued', wave: 1, campaign_id: 'B', depends_on: ['A-1'] },
      { id: 'C-1', state: 'queued', wave: 1, campaign_id: 'C', depends_on: ['B-1'] },
      { id: 'D-1', state: 'queued', wave: 1, campaign_id: 'D', depends_on: ['C-1', 'A-1'] },
    ],
  };
  const rows = rowsOf(chain);
  const html = panoramaHTML(chain, rows, streamsOf(chain, rows), null, undefined, 'zh');
  assert.match(html, /data-cid="A" data-col="0"/);
  assert.match(html, /data-cid="B" data-col="1"/);
  assert.match(html, /data-cid="C" data-col="2"/);
  assert.match(html, /data-cid="D" data-col="3"/, '最长上游路径决定列深');
  const cyclic: Snap = {
    campaigns: [{ id: 'A' }, { id: 'B' }],
    flying: [
      { id: 'A-1', state: 'queued', wave: 1, campaign_id: 'A', depends_on: ['B-1'] },
      { id: 'B-1', state: 'queued', wave: 1, campaign_id: 'B', depends_on: ['A-1'] },
    ],
  };
  const cycRows = rowsOf(cyclic);
  const cyc = panoramaHTML(cyclic, cycRows, streamsOf(cyclic, cycRows), null, undefined, 'zh');
  assert.equal((cyc.match(/class="camp-zone-box/g) ?? []).length, 2, '成环时按稳定顺序回退，绝不死循环');
});

test('syncWires stacks every campaign box per column by measured chassis height and redraws cross-box wires', () => {
  const tile = (id: string, deps: string, wave: string) => ({
    dataset: { cardId: id, deps, wave, stream: 'alpha' },
    offsetParent: null, offsetTop: 10, offsetLeft: 11, offsetWidth: 274, offsetHeight: 74,
    parentElement: { offsetTop: 40, offsetLeft: 10 },
    classList: { contains: () => false },
  });
  const chassis = (cid: string, wx: string, height: number, tiles: ReturnType<typeof tile>[]) => ({
    dataset: { cid, wx, wy: '74' }, style: {} as Record<string, string>, offsetHeight: height, offsetLeft: Number(wx), offsetTop: 74,
    querySelectorAll: (sel: string) => (sel === '.war-tile[data-card-id]' ? tiles : []),
  });
  const zone = (cid: string, col: string) => ({ dataset: { cid, col, zx: '16', zy: '22' }, style: {} as Record<string, string>, offsetWidth: 460, offsetHeight: 300 });
  const zones = [zone('A', '0'), zone('B', '0'), zone('C', '1')];
  const boxes = [
    chassis('A', '36', 300, [tile('A-1', '', 'A:W1')]),
    chassis('B', '36', 200, [tile('B-1', '', 'B:W1')]),
    chassis('C', '560', 260, [tile('C-1', 'A-1,B-1', 'C:W1')]),
  ];
  const svg = { setAttribute: () => {}, innerHTML: '' };
  const stage = {
    dataset: { w: '1068', h: '900' }, offsetWidth: 1068, offsetHeight: 900,
    style: { transform: '', height: '' } as Record<string, string>, classList: { toggle: () => {} },
    querySelector: (sel: string) => (sel === '.conduit-svg' ? svg : null),
    querySelectorAll: (sel: string) => (sel === '.camp-zone-box' ? zones : sel === '.wave-chassis' ? boxes : []),
  };
  const viewport = {
    clientWidth: 900, clientHeight: 600, parentElement: null,
    querySelector: (sel: string) => (sel === '.pan-stage' ? stage : null),
    addEventListener: () => {},
  } as unknown as HTMLElement;
  const camera = createPanorama();
  camera.mount(viewport);
  camera.syncWires();
  assert.equal(zones[0]!.style.top, '22px', '列首外框贴合基线');
  assert.equal(boxes[0]!.dataset.wy, '74');
  assert.equal(zones[1]!.style.top, '380px', '同列下方战役外框按上方机箱实测高度下推');
  assert.equal(boxes[1]!.dataset.wy, '432', '同列下方机箱 top/dataset.wy 同步下推');
  assert.equal(zones[2]!.style.top, '22px', '右列独立从基线开始');
  assert.equal(boxes[2]!.dataset.wy, '74');
  assert.match(svg.innerHTML, /data-from="A-1" data-to="C-1"/);
  assert.match(svg.innerHTML, /data-from="B-1" data-to="C-1"/, '跨框连线全部重绘');
});

test('plan original text prefers the registered campaign doc and drops late responses after a switch', () => {
  const actions = readFileSync(new URL('../src/ui/panel-actions.ts', import.meta.url), 'utf8');
  const seqIdx = actions.indexOf('const seq = ++ctx.docSeq;');
  const fbIdx = actions.indexOf('if (!camp?.doc_path && !legacyDoc) { fallback(); return; }');
  assert.ok(seqIdx > 0 && fbIdx > seqIdx, '切到无原文战役前必须先递增 docSeq，防止前一场迟到响应覆盖');
  assert.match(actions, /ctx\.last\.plan\?\.doc/, '旧快照登记 plan.doc 也必须走单源预览入口');
  assert.match(actions, /hufu_ui_doc_preview', \{ doc: 'plan'/);
  assert.match(actions, /if \(seq !== ctx\.docSeq \|\| ws !== ctx\.activeWorkspace\(\)\) return;/);
  assert.match(actions, /ctx\.wizard = \{ \.\.\.ctx\.wizard, planOpen: true, campaignId: target \}/, 'missing_doc 平滑回退');
  const snap: Snap = {
    plan: { goal: '主战役目标', ticket_ids: ['A-1'] },
    campaigns: [
      { id: 'A', plan: { goal: '甲战役目标', ticket_ids: ['A-1'], wave_slots: { '1': { label: '首波' } } } },
      { id: 'B' },
    ],
    flying: [
      { id: 'A-1', title: '甲一', state: 'running', wave: 1, campaign_id: 'A', stream_id: 's-a' },
      { id: 'B-1', title: '乙一', state: 'queued', wave: 1, campaign_id: 'B', stream_id: 's-b' },
    ],
  };
  assert.match(planDocumentText(snap, [], 'A'), /# 甲战役目标/);
  assert.match(planDocumentText(snap, [], 'A'), /计划编号：A/);
  assert.match(planDocumentText(snap, [], 'A'), /波次 1：首波/);
  assert.match(planDocumentText(snap, []), /# 主战役目标/, '未选战役时回退过渡期镜像 plan');
  const rows = rowsOf(snap);
  const panHtml = panoramaHTML(snap, rows, streamsOf(snap, rows), null, undefined, 'zh');
  const bBox = panHtml.slice(panHtml.indexOf('data-cid="B"'));
  assert.doesNotMatch(bBox, /主战役目标/, '缺少自身 plan 的战役不得借用全局 s.plan 目标');
  const bPlan = planHTML(snap, rows, new Set(), 'B');
  assert.doesNotMatch(bPlan, /主战役目标|甲一|s-a/, '缺 ticket_ids 的战役不得借用其他战役成员或路线');
  assert.match(bPlan, /0\/1/, '仅按自身 campaignId 计入 B-1');
  const panel = readFileSync(new URL('../src/ui/panel.ts', import.meta.url), 'utf8');
  assert.match(panel, /<pre style="font-size:\$\{px\}px" class="doc-pre">\$\{esc\(docPreview\.text\)\}<\/pre>/);
});

test('in-place retried queued ticket keeps prior impl badge in both row and top summary bar', () => {
  const now = new Date().toISOString();
  const snap: Snap = { flying: [
    { id: 'T-RUN', title: '运行中', state: 'running', executor: EXEC, updated_at: now },
    { id: 'T-QUEUED-RETRY', title: '原地重试排队', state: 'queued', executor: EXEC, updated_at: now },
    { id: 'T-QUEUED-NEW', title: '新建未派发', state: 'queued', executor: null, updated_at: now },
  ] };
  const html = renderOverview(snap);
  assert.match(html, new RegExp(`${EXEC} ×2`));
  assert.equal((html.match(/class="cli-chip"/g) ?? []).length, 2);
});
