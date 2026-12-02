import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { overviewControls, panoramaHTML } from '../src/ui/panorama.ts';
import { boardHTML, isArchivedRow, overviewHTML, rowsOf, translate, visibleBulletinsOf, type Snap } from '../src/ui/views.ts';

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

test('overview controls show stream progress and a panorama height toggle', () => {
  const controls = overviewControls('panorama', [{ id: 'panel', label: '面板<&', total: 4, merged: 3 }, { id: 'api', label: 'API' }], 'panel', 'zh');
  assert.match(controls, /面板&lt;&amp; 3\/4/);
  assert.match(controls, /API 0\/0/);
  assert.match(controls, /data-act="pan-tall"[^>]*>加高画布</);
  const tall = panoramaHTML({}, [], [], null, undefined, 'zh', true);
  assert.match(tall, /class="panorama tall"/);
});

test('overview shows workload totals and a safely linkable milestone binding', () => {
  const snap: Snap = {
    today_workload: { merged_tickets: 3, dispatches: 7, input_tokens: 120, output_tokens: 40 },
    detected_tracker: { kind: 'github', project: 'example/panel' },
    plan: { goal: '面板修复', tracker_binding: { mode: 'bound_plan', milestone: '0.2.13', milestone_url: 'https://example.com/milestone/13?x=1&y=2' } },
  };
  const html = renderOverview(snap, null, true);
  assert.match(html, /今日工作量.*已合 3.*外模派发 7.*Token 入 120 \/ 出 40/);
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
  assert.match(renderOverview(snap), /今日工作量.*已合 1.*外模派发 2.*Token 入 70 \/ 出 20/);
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
