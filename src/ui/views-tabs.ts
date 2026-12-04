import type { ModelScoreDay as Day, ModelScoreItem as Model, RunbookStatsView } from '../types.ts';
import {
  ACTIVE, HOLD, HOT, MODE, TRACK, bulletinTodayOf, campaignPlanOf, campaignsOf, clamp, clean, contextBand, dur, elapsedHtml, esc, execPill,
  historyTicketCount, hostTxt, mark, num, num0, planMemberIds, poolFor, rawTitle, resetTxt, stLabel, taskEffectsHTML, taskVisualClass, todayWorkloadHTML, uiTerms,
  type Lang, type Row, type Snap, type Stream, type Translate,
} from './views.ts';

export type RuntimeOptions = { lang: Lang; openTasks: ReadonlySet<string>; taskDetailHTML: (row: Row) => string; streamId: string | null; showHistory?: boolean; progressTicket?: string | null; wide?: boolean };
const sectionHead = (kicker: string, title: string, aside = '') => `<div class="rt-box-hd"><span>${kicker ? `<small>${esc(kicker)}</small>` : ''}<b>${esc(title)}</b></span>${aside}</div>`;
const coreState = (state: string) => state === 'merged' ? 'core-merged' : state === 'reviewing' ? 'core-reviewing' : HOT.has(state) ? 'core-running' : (HOLD.has(state) || state === 'failed' || state === 'ready_to_merge') ? 'core-err' : 'core-queued';
const unfinished = (row: Row) => row.state !== 'merged' && row.state !== 'stopped';
const CN_NUM = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

function eliminationHTML(s: Snap, rows: Row[], { lang, showHistory, progressTicket, taskDetailHTML, wide }: RuntimeOptions): string {
  const members = planMemberIds(s);
  const shown = showHistory || !members ? rows : rows.filter((row) => members.has(row.id) || unfinished(row));
  const merged = shown.filter((row) => row.state === 'merged').length;
  const pct = shown.length ? Math.round(merged * 100 / shown.length) : 0;
  const localN = shown.filter((row) => row.host === 'local').length;
  const remoteN = shown.length - localN;
  const historyN = historyTicketCount(s);
  const toggle = showHistory || historyN > 0 ? `<button type="button" class="text-link" data-act="pan-history" aria-pressed="${Boolean(showHistory)}">${showHistory ? '仅当前计划' : `含历史 (+${historyN})`}</button>` : '';
  const selected = !wide ? shown.find((row) => row.id === progressTicket) : undefined;
  const narrowDetail = selected ? `<div class="narrow-cell-detail"><b>${clean(rawTitle(selected.title))}</b>${taskDetailHTML(selected)}</div>` : '';
  const cells = shown.map((row) => {
    const hostCls = row.host === 'local' ? 'host-local' : 'host-remote';
    return `<button type="button" class="dual-cell ${hostCls}" data-act="progress-ticket" data-id="${esc(row.id)}" data-hover-ticket="${esc(row.id)}" aria-expanded="${row.id === progressTicket}" title="${esc(`${row.id} · ${rawTitle(row.title)} [${hostTxt(row.host)}] · ${stLabel(row.state, lang)} · 悬停连线/点击定位画板`)}"><span class="dc-core ${coreState(row.state)}"></span></button>`;
  }).join('') || '<i class="slot-empty">待命</i>';
  return `<section class="matrix-panel"><div class="mp-hd"><div class="mp-stat"><span>任务进度</span><em>${merged}</em><span>/ ${shown.length}</span>${merged > 0 ? `<span class="combo-pill">×${merged}</span>` : ''}</div>${toggle}</div><div class="elim-progress"><span style="width:${pct}%"></span></div><div class="dual-grid">${cells}</div><div class="mp-legend"><span class="lg-grp"><span class="lg-it"><i class="lg-box lg-ok"></i>已合</span><span class="lg-it"><i class="lg-box lg-live"></i>在飞</span><span class="lg-it"><i class="lg-box lg-rev"></i>审校</span><span class="lg-it"><i class="lg-box lg-err"></i>卡点</span></span><span class="lg-grp"><span class="lg-it"><i class="lg-box lg-loc"></i>本机 ${localN}</span><span class="lg-it"><i class="lg-box lg-rem"></i>远端 ${remoteN}</span></span></div>${narrowDetail}</section>`;
}

function liveMonitorHTML(opts: RuntimeOptions, rows: Row[]): string {
  const live = rows.filter((row) => ACTIVE.has(row.state) || HOLD.has(row.state) || row.state === 'ready_to_merge');
  const list = live.slice(0, 8).map((row) => {
    const open = !opts.wide && opts.openTasks.has(row.id);
    const act = opts.wide ? 'pan-ticket' : 'detail';
    return `<article class="fly-item ${taskVisualClass(row)}"><button type="button" data-act="${act}" data-id="${esc(row.id)}" data-hover-ticket="${esc(row.id)}" aria-expanded="${open}">${taskEffectsHTML(row)}<span class="fly-top"><code>${esc(row.id)}</code><b>${clean(rawTitle(row.title))}</b><i>${esc(stLabel(row.state, opts.lang))}</i></span><span class="fly-meta">${mark(row.executor)}${esc(execPill(row.executor, row.mv, row.th))} · ${esc(hostTxt(row.host))}</span></button>${open ? opts.taskDetailHTML(row) : ''}</article>`;
  }).join('');
  return `<section class="rt-box">${sectionHead('', '运行中任务', `<span class="live-count">${live.length} 执行中</span>`)}<div class="fly-list">${list || '<p class="empty">当前无在飞进程，系统待命中。</p>'}</div></section>`;
}

export function routeStagesHTML(rows: Row[], selected: string | null, planStreams?: Stream[]): string {
  const meta = new Map((planStreams ?? []).map((st) => [st.id, st]));
  const ids = [...new Set([...(planStreams ?? []).map((st) => st.id), ...rows.map((row) => row.streamId)])];
  const streams: Stream[] = ids.length
    ? ids.map((id) => ({ id, label: meta.get(id)?.label || (id === 'default' ? '主干路线' : id), summary: meta.get(id)?.summary }))
    : [{ id: 'default', label: '主干路线' }];
  const cards = streams.map((stream) => {
    const list = rows.filter((row) => row.streamId === stream.id), done = list.filter((row) => row.state === 'merged').length;
    const active = list.some((row) => HOT.has(row.state));
    const completeAll = list.length > 0 && done === list.length;
    const pct = list.length ? Math.round(done * 100 / list.length) : 0;
    const waves = [...new Set(list.map((row) => row.wave))].sort((a, b) => a - b);
    const nodes = waves.map((wave, idx) => {
      const group = list.filter((row) => row.wave === wave), wDone = group.filter((row) => row.state === 'merged').length;
      const wComplete = group.length > 0 && wDone === group.length, wHot = group.some((row) => HOT.has(row.state));
      const ico = wComplete ? '✓' : wHot ? '⚡' : '○';
      return `${idx > 0 ? `<i class="sw-connector${wComplete ? ' done' : ''}"></i>` : ''}<span class="sw-node-pill ${wComplete ? 'wn-done' : wHot ? 'wn-act' : ''}">W${wave} ${ico} ${wDone}/${group.length}</span>`;
    }).join('');
    const stCls = completeAll ? 'st-completed' : active ? 'st-executing' : 'st-planning';
    const fillCls = completeAll ? 'col-done' : active ? 'col-exec' : 'col-plan';
    const crest = completeAll ? `${stream.id} · 已通关` : active ? `${stream.id} · 推进中` : stream.id;
    return `<button type="button" class="camp-stage-card ${stCls} ${selected === stream.id ? 'on' : ''}" data-act="ov-stream" data-stream="${esc(stream.id)}" data-hover-stream="${esc(stream.id)}">${active ? '<span class="csc-scan" aria-hidden="true"></span>' : ''}<span class="csc-top"><i class="stage-crest">${esc(crest)}</i><b>${esc(stream.label)}</b><em>${done}/${list.length}</em></span>${stream.summary ? `<span class="csc-goal">${clean(stream.summary)}</span>` : ''}<span class="stage-wave-nodes">${nodes || '<span class="sw-node-pill">等待工单</span>'}</span><span class="stage-energy-bar"><i class="seb-fill ${fillCls}" style="width:${pct}%"></i></span>${completeAll ? '<span class="stage-mini-seal" aria-hidden="true">合</span>' : ''}</button>`;
  }).join('');
  // 竖版隐藏「悬停高亮画板」提示（.surface-narrow .stage-hover-hint），宽屏保留整链悬停引导。
  return `<section class="rt-box route-stages"><div class="rt-box-hd"><span><small>STAGE HUD<span class="stage-hover-hint"> · 悬停高亮画板</span></small><b>路线推进</b></span></div><div class="stage-grid">${cards}</div></section>`;
}

export function runtimeHTML(s: Snap, rows: Row[], opts: RuntimeOptions): string {
  const active = rows.filter((row) => ACTIVE.has(row.state)).length, ready = rows.filter((row) => row.state === 'ready_to_merge').length;
  const merged = rows.filter((row) => row.state === 'merged').length, today = bulletinTodayOf(s);
  const total = typeof s.events_total === 'number' ? s.events_total : (s.bulletin_total ?? (s.bulletin ?? []).length);
  return `<div class="rt-kpi-grid"><div class="rt-kpi"><b class="${active ? 'kpi-live' : ''}">${active}</b><span>执行中</span></div><div class="rt-kpi"><b>${ready}</b><span>待合入</span></div><div class="rt-kpi"><b class="kpi-ok">${merged}</b><span>已合入</span></div><div class="rt-kpi" title="累计 ${num0(total)} 条"><b>${today}</b><span>今日战报</span></div></div>${eliminationHTML(s, rows, opts)}${liveMonitorHTML(opts, rows)}`;
}

export function guardDockHTML(s: Snap, docButtons: string, open: boolean): string {
  const guard = s.guard ?? {}, reanchors = num0(guard.reanchors), debt = num0(guard.prior_debt);
  const ctxTok = typeof guard.context_tokens === 'number' && guard.context_tokens > 0 ? guard.context_tokens : null;
  const band = contextBand(guard, num0(guard.compactions), ctxTok);
  const state = s.state_doc?.lines?.slice(0, 10).join('\n') || '展开后可只读查看会话状态。';
  const status = debt > 0 ? '待收口' : band.level === 'critical' ? '临界' : band.level === 'warn' ? '注意' : '平稳';
  return `<section class="guard-anchor-box guard-slim ${open ? 'open' : ''}"><div class="guard-slim-row"><button type="button" class="guard-anchor-head" data-act="guard-toggle" aria-expanded="${open}"><span class="green-dot"></span><span><small>会话状态</small><b>${status} · 重锚 ${reanchors} · 待收口 ${debt}</b></span><i>${open ? '▴' : '▾'}</i></button><span class="guard-doc-actions">${docButtons}</span></div>${open ? `<div class="acc open"><div class="acc-in"><div class="guard-drawer-wrap"><pre class="state-doc-glance">${esc(state)}</pre></div></div></div>` : ''}</section>`;
}

function streamBar(s: Snap, id: string, label: string, rows: Row[], scoped = false): string {
  const found = scoped ? undefined : (s.streams ?? []).find((stream) => stream.id === id);
  const own = rows.filter((r) => r.streamId === id);
  const total = num0(found?.total, own.length), merged = num0(found?.merged, own.filter((r) => r.state === 'merged').length);
  const pct = total ? Math.round(merged * 100 / total) : 0;
  return `<button type="button" class="plan-stream-row" data-act="ov-stream" data-stream="${esc(id)}" data-hover-stream="${esc(id)}"><span class="psr-top"><b>${esc(label)}</b><em>${merged}/${total} · ${pct}%</em></span><span class="stage-energy-bar stream-bar"><i class="seb-fill ${total && merged === total ? 'col-done' : 'col-exec'}" style="width:${pct}%"></i></span></button>`;
}

export function planHTML(s: Snap, allRows: Row[] = [], closedWaves: ReadonlySet<string> = new Set(), campaignId: string | null = null): string {
  const campPlan = campaignPlanOf(s, campaignId);
  const plan = campaignId ? campPlan : (campPlan ?? s.plan), waves = Object.entries(plan?.wave_slots ?? {});
  const listed = (campPlan?.ticket_ids ?? []).map((id) => String(id).trim()).filter(Boolean);
  const members = listed.length ? new Set(listed) : campaignId ? null : planMemberIds(s);
  const camps = campaignsOf(s);
  const campBar = camps.length > 1
    ? `<div class="plan-camp-bar" role="group" aria-label="切换战役"><button type="button" class="ov-chip" data-act="camp-all" aria-pressed="${campaignId === null}">全部战役</button>${camps.map((c) => `<button type="button" class="ov-chip" data-act="camp-pick" data-cid="${esc(c.id)}" aria-pressed="${c.id === campaignId}">${esc(c.id)}</button>`).join('')}</div>`
    : '';
  const planRows = members ? allRows.filter((r) => members.has(r.id)) : campaignId ? allRows.filter((r) => r.campaignId === campaignId) : allRows;
  const planDone = planRows.filter((r) => r.state === 'merged').length;
  const planPct = planRows.length ? Math.round(planDone * 100 / planRows.length) : 0;
  const historyN = historyTicketCount(s);
  const rules = (s.capsules ?? []).filter((capsule) => capsule.status !== 'draft' || num0(capsule.verified_saves) > 0).length;
  const drafts = (s.capsules ?? []).length - rules;
  const bind = plan?.tracker_binding;
  const metaBadge = [plan?.campaign_id || campaignId ? `战役 ${plan?.campaign_id || campaignId}` : '', bind?.mode, plan?.milestone ? `Milestone ${plan.milestone}` : ''].filter(Boolean).join(' · ');
  const allClosed = waves.length > 0 && waves.every(([w]) => closedWaves.has(w));

  const rawStreams = plan?.streams?.length ? plan.streams : campaignId ? [...new Set(planRows.map((r) => r.streamId).filter(Boolean))].map((id) => ({ id, label: id })) : (s.streams ?? []);
  const streamBars = rawStreams.map((st) => streamBar(s, st.id, st.label || st.id, planRows, Boolean(campaignId))).join('') || '<p class="empty">暂无分路线资料。</p>';
  const waveBlocks = waves.map(([wave, raw]) => {
    const slot = typeof raw === 'string' ? { label: raw, summary: '', slot_id: '' } : raw;
    const wNum = Number(wave);
    const wRows = Number.isFinite(wNum) ? planRows.filter((r) => r.wave === wNum) : [];
    const wDone = wRows.filter((r) => r.state === 'merged').length;
    const wPct = wRows.length ? Math.round(wDone * 100 / wRows.length) : 0;
    const open = !closedWaves.has(wave);
    const lines = wRows.map((r) => {
      const ico = r.state === 'merged' ? '<span class="od-st ok">✓</span>' : HOT.has(r.state) ? '<span class="od-st live">●</span>' : '<span class="od-st">○</span>';
      const depTxt = r.dependsOn.length ? ` ← ${r.dependsOn.join(', ')}` : '';
      return `<button type="button" class="od-line-wrap" data-act="pan-ticket" data-id="${esc(r.id)}" data-hover-ticket="${esc(r.id)}" title="${esc(rawTitle(r.title))}"><span class="od-line">${ico}<span class="od-txt"><code>${esc(r.id)}</code> ${clean(rawTitle(r.title))}${depTxt ? `<small>${esc(depTxt)}</small>` : ''}</span><span class="od-exec">${mark(r.executor)}</span></span></button>`;
    }).join('');
    const title = `第${CN_NUM[wNum] ?? wave}波：${(slot.label || slot.slot_id || '未命名').replace(/^W\d+\s*[·\-:]?\s*/i, '')}`;
    return `<div class="od-wave-block${open ? '' : ' is-folded'}" data-doc-wkey="W${esc(wave)}"><button type="button" class="od-w-toggle" data-act="plan-wave-toggle" data-wave="${esc(wave)}" aria-expanded="${open}"><span class="od-w-title"><span>${esc(title)}</span><span class="od-w-right">${wRows.length ? `<em>${wDone}/${wRows.length}</em>` : ''}${slot.slot_id ? `<span class="tactic-pill">◆ ${esc(slot.slot_id)}</span>` : ''}<i>${open ? '▾' : '▸'}</i></span></span></button><div class="acc ${open ? 'open' : ''}"><div class="acc-in">${slot.summary ? `<p class="od-w-sum">${clean(slot.summary)}</p>` : ''}${wRows.length ? `<div class="od-prog-row"><span>战果 ${wDone}/${wRows.length}</span><div class="od-prog-track"><div class="od-prog-fill ${wDone === wRows.length ? 'done' : 'live'}" style="width:${wPct}%"></div></div><span>${wPct}%</span></div>` : ''}${lines}</div></div></div>`;
  }).join('') || '<p class="empty">暂无波次安排。</p>';

  const waveAllBtn = waves.length ? `<button type="button" class="text-link" data-act="plan-waves-all" data-id="${allClosed ? 'expand' : 'collapse'}">${allClosed ? '全部展开 ▾' : '全部收起 ▴'}</button>` : '';
  const historyCard = historyN > 0
    ? `<section class="rt-box">${sectionHead('', '历史归档批次', `<button type="button" class="text-link" data-act="pan-history">在沙盘切换查看 (+${historyN}) ↗</button>`)}<p class="psc-sum">当前计划外另有 ${historyN} 条历史工单，默认折叠保持画板清爽。</p></section>`
    : '';
  return `<div class="plan-page"><div class="plan-hero"><small>${esc(metaBadge || '独立计划书 · 只读')}</small><h2>${esc(plan?.goal || '尚未登记当前计划')}</h2>${planRows.length ? `<div class="plan-hero-prog"><span>当前计划总进度 ${planDone}/${planRows.length} (${planPct}%)</span><span class="stage-energy-bar"><i class="seb-fill ${planDone === planRows.length ? 'col-done' : 'col-exec'}" style="width:${planPct}%"></i></span></div>` : ''}<div class="plan-actions"><button type="button" class="launch-btn" data-act="wizard-open">30 秒发车向导</button><button type="button" class="plan-md-chip" data-act="plan-doc" data-cid="${esc(campaignId ?? '')}">📄 计划书原文</button><button type="button" class="plan-md-chip" data-act="plan-preview">合成预览（可缩放）</button></div></div>${campBar}<section class="rt-box">${sectionHead('按业务模块 · 悬停高亮画板', '路线进度')}<div class="plan-stream-list">${streamBars}</div></section><section class="order-doc">${sectionHead('按依赖节拍 · 点击波次可折叠', '波次安排', waveAllBtn)}${waveBlocks}</section>${historyCard}<p class="empty">经验规则 ${rules} 条${drafts ? ` · 零样本草稿 ${drafts} 条已折叠，见策略页` : ''}</p></div>`;
}

const daysOf = (s: Snap, host: string): Day[] => {
  if (host === 'all') return s.scorecard_by_host?.all ?? s.scorecard ?? [];
  const rows = s.scorecard_by_host?.[host];
  return Array.isArray(rows) ? rows : [];
};
const selectedDay = (s: Snap, state: ScoreState): Day | undefined => { const days = daysOf(s, state.scoreHost); return days.find((day) => day.key === state.scoreKey) ?? days.find((day) => day.live) ?? days[days.length - 1]; };
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
function weighted(models: Model[], key: 'pass_k3' | 'net_intercept_rate' | 'avg_cost_usd'): number | null {
  const valid = models.filter((model) => finite(model[key]) && model.runs > 0);
  const runs = valid.reduce((sum, model) => sum + model.runs, 0);
  return runs ? valid.reduce((sum, model) => sum + (model[key] as number) * model.runs, 0) / runs : null;
}
function hardStandardsHTML(day: Day | undefined): string {
  const models = day?.models ?? [], pass3 = weighted(models, 'pass_k3'), intercept = weighted(models, 'net_intercept_rate'), cost = weighted(models, 'avg_cost_usd');
  const pct = (value: number | null) => value == null ? '—' : `${num(value)}%`;
  return `<div class="score-kpi-grid"><div class="score-kpi"><span>首过率</span><b>${day?.runs ? `${num(day.first_pass)}%` : '—'}</b></div><div class="score-kpi"><span>3单稳态 Pass^3</span><b class="kpi-gold">${pct(pass3)}</b></div><div class="score-kpi"><span>净拦截</span><b>${pct(intercept)}</b></div><div class="score-kpi"><span>单票均耗</span><b>${cost == null ? '—' : `$${cost.toFixed(2)}`}</b></div></div>`;
}
function mergeModels(models: Model[]): Model[] {
  const groups = new Map<string, Model[]>();
  for (const model of models) { const id = model.executor || model.id, list = groups.get(id) ?? []; list.push(model); groups.set(id, list); }
  return [...groups.entries()].map(([id, list]) => {
    const runs = list.reduce((sum, model) => sum + model.runs, 0), avg = (key: 'score' | 'rel' | 'low_rev' | 'quality' | 'eff' | 'avg_dur_s') => runs ? list.reduce((sum, model) => sum + model[key] * model.runs, 0) / runs : 0;
    const rework = list.reduce((sum, model) => sum + model.rework, 0);
    return { ...list[0]!, id, executor: id, role: new Set(list.map((model) => model.role)).size > 1 ? '编码 · 复核' : list[0]!.role, runs, rework, score: avg('score'), rel: avg('rel'), low_rev: avg('low_rev'), quality: avg('quality'), eff: avg('eff'), avg_dur_s: avg('avg_dur_s'), first_pass_rate: runs ? 100 * (runs - rework) / runs : 0, pass_k3: weighted(list, 'pass_k3') ?? undefined, net_intercept_rate: weighted(list, 'net_intercept_rate') ?? undefined, avg_cost_usd: weighted(list, 'avg_cost_usd') };
  }).sort((a, b) => b.score - a.score);
}
export type ScoreState = { lang: Lang; t: Translate; scoreMode: 'version' | 'executor'; showLegacy: boolean; scoreKey: string | null; scoreHost: string; openDims: ReadonlySet<string> };
function modelRowHTML(model: Model, open: boolean): string {
  const dims: Array<[string, number, number]> = [['可靠度', model.rel, 35], ['少返工', model.low_rev, 25], ['质量分', model.quality, 25], ['效率分', model.eff, 15]];
  const bars = dims.map(([label, value, max], i) => `<div class="dim-item"><div class="dim-hd"><span>${label} (${max})</span><b>${num(value)}</b></div><div class="dim-track"><div class="dim-fill dim-${['rel', 'rev', 'qual', 'eff'][i]}" style="width:${clamp(value * 100 / max)}%"></div></div></div>`).join('');
  const scoreCls = model.score >= 85 ? 'tier-ok' : model.score >= 70 ? 'tier-warn' : 'tier-err';
  const pass3 = finite(model.pass_k3) ? `${num(model.pass_k3)}%` : '—';
  const net = finite(model.net_intercept_rate) ? `${num(model.net_intercept_rate)}%` : '—';
  const cost = finite(model.avg_cost_usd) ? `$${model.avg_cost_usd.toFixed(2)}` : '—';
  return `<article class="score-row score-card-clean"><div class="sc-r1"><div class="sc-left">${mark(model.executor || model.id)}<span class="sc-name">${esc(model.id)}</span><span class="sc-role">${esc(model.role)}</span></div><div class="sc-right"><span class="sc-num ${scoreCls}">${model.runs ? num(model.score) : '—'}</span></div></div><div class="sc-human">完成 ${model.runs} 次 · 首过 ${num(model.first_pass_rate ?? 0)}% · 净拦截 ${net} · 均耗 ${dur(model.avg_dur_s)}</div><div class="clean-kpi-row"><div class="ck-item"><span class="ck-lbl">首过率</span><span class="ck-val">${num(model.first_pass_rate ?? 0)}%</span></div><div class="ck-item"><span class="ck-lbl">3单稳态</span><span class="ck-val kpi-gold">${pass3}</span></div><div class="ck-item"><span class="ck-lbl">净拦截</span><span class="ck-val">${net}</span></div><div class="ck-item"><span class="ck-lbl">单票均耗</span><span class="ck-val">${cost}</span></div></div><div class="acc ${open ? 'open' : ''}"><div class="acc-in"><div class="dim-grid">${bars}</div></div></div><button type="button" class="dim-toggle" data-act="sdim" data-id="${esc(model.id)}">${open ? '收起四维构成条 ▴' : '展开四维构成条 ▸'}</button></article>`;
}
export function scoreHTML(s: Snap, rows: Row[], state: ScoreState): string {
  const days = daysOf(s, state.scoreHost), day = selectedDay(s, state), raw = day?.models ?? [];
  let models = state.scoreMode === 'executor' ? mergeModels(raw) : raw.filter((model) => !model.legacy || state.showLegacy);
  if (state.scoreMode === 'version' && raw.some((model) => !model.legacy) && !state.showLegacy) models = raw.filter((model) => !model.legacy);
  const bars = days.map((item) => `<button type="button" class="day-btn ${item.key === day?.key ? 'on' : ''}" data-act="day" data-key="${item.live ? 'live' : esc(item.key)}"><span class="day-val">${item.runs ? num(item.avg) : '—'}</span><span class="day-col"><span class="day-fill ${item.avg >= 90 ? 'tier-ok' : item.avg >= 75 ? 'tier-warn' : 'tier-err'}" style="height:${Math.max(8, clamp(item.avg))}%"></span></span><span class="day-lbl">${item.live ? '今日' : esc(item.label)}</span></button>`).join('');
  const hosts = s.scorecard_by_host ? [{ key: 'all', label: '全部' }, { key: 'local', label: '本机' }, ...Object.keys(s.scorecard_by_host).filter((key) => key !== 'all' && key !== 'local').map((key) => ({ key, label: key }))] : [];
  const empty = state.scoreHost !== 'all' && !days.some((item) => item.runs > 0) ? '该执行主机暂无样本' : '这一天还没有模型样本。';
  return `${todayWorkloadHTML(s, rows, state.lang)}${hardStandardsHTML(day)}<div class="bench-top"><span>${day?.live ? '今日实时' : esc(day?.label || '7 日趋势')} · 样本 ${num0(day?.runs)} 次</span><b class="bench-avg">${day?.runs ? num(day.avg) : '—'}</b></div><div class="day-strip">${bars}</div><div class="filter-bar"><span class="host-filter-label">按执行主机</span><div class="seg-tabs">${hosts.map((host) => `<button type="button" class="seg-tab ${state.scoreHost === host.key ? 'on' : ''}" data-act="shost" data-host="${esc(host.key)}">${esc(host.label)}</button>`).join('')}</div></div><div class="filter-bar"><div class="seg-tabs"><button type="button" class="seg-tab ${state.scoreMode === 'version' ? 'on' : ''}" data-act="smode" data-mode="version">按版本</button><button type="button" class="seg-tab ${state.scoreMode === 'executor' ? 'on' : ''}" data-act="smode" data-mode="executor">按执行器汇总</button></div>${raw.some((model) => model.legacy) ? `<button type="button" class="text-link" data-act="legacy">${state.showLegacy ? '收起历史版本' : '展开历史版本'}</button>` : ''}</div><div class="score-list">${models.length && (state.scoreHost === 'all' || days.some((item) => item.runs > 0)) ? models.map((model) => modelRowHTML(model, !state.openDims.has(model.id))).join('') : `<p class="empty">${empty}</p>`}</div>`;
}

function routePolicyHTML(s: Snap, list: string[], pin: string | null | undefined, busy: Snap['busy_executors'], tel: Snap['telemetry'], capPct: number): string {
  const ids = [...new Set([...(pin ? [pin] : []), ...list])];
  return ids.map((id, index) => {
    const pool = poolFor(id, tel ?? null, s.executors?.pools), used = pool?.used_pct ?? null, live = busy?.[id];
    return `<div class="rc-row"><div class="rc-top"><span class="rc-rank ${index === 0 ? 'first' : ''}">${index + 1}</span><div class="rc-mid">${mark(id)}<span class="rc-name">${esc(id)}</span><span class="rc-tag">${id === pin ? '黄金插槽 · 会话置顶' : '动态路由候选'}</span></div><span class="rc-state ${live?.busy ? 'busy' : 'idle'}">${live?.busy ? `忙 · ${esc(live.ticket_id)} · ${elapsedHtml(live.elapsed_s, true)}` : '空闲'}</span></div>${used == null ? '' : `<div class="quota-row"><span>${num(used)}%</span><div class="q-track"><div class="q-fill ${used >= capPct ? 'hot' : ''}" style="width:${clamp(used)}%"></div></div><span>${esc(resetTxt(pool?.hours_to_reset))}</span></div>`}</div>`;
  }).join('') || '<p class="empty">尚未配置执行器。</p>';
}
const tierLine = (label: string, ids?: string[]) => `<div class="spec-row"><span class="spec-k">${label}</span><span class="spec-v">${ids?.length ? ids.map(esc).join('、') : '未配置'}</span></div>`;
const ruleStatus = (capsule: NonNullable<Snap['capsules']>[number]) => capsule.status === 'tripped' ? '已拦截' : capsule.status === 'stale' ? '已过期' : capsule.mode === 'enforce' ? '已生效' : '观察中';
const ruleMode = (capsule: NonNullable<Snap['capsules']>[number]) => capsule.status === 'tripped' ? 'tripped' : capsule.status === 'stale' ? 'stale' : capsule.mode === 'enforce' ? 'enforce' : 'advisory';
const ruleModeLabel = (capsule: NonNullable<Snap['capsules']>[number]) => capsule.status === 'tripped' ? 'tripped' : capsule.mode === 'enforce' ? 'enforce' : 'advisory';
function slotStepsHTML(slot: NonNullable<Snap['slots']>[number]): string {
  const rev = slot.review_mode === 'dual' ? '2路异族并审' : '1路异族单审';
  const steps: Array<[string, string]> = [['单卡编码', ''], [rev, 'rev'], [`并行 ≤ ${num0(slot.max_parallel, 1)}`, slot.overflow_to_ssh ? 'gate' : ''], ['全绿合入', 'ok']];
  return `<div class="step-flow">${steps.map(([txt, cls], i) => `${i > 0 ? '<span class="sf-arr">──▶</span>' : ''}<span class="sf-node ${cls}">${esc(txt)}</span>`).join('')}</div>`;
}
const runbookOf = (s: Snap): RunbookStatsView | undefined => (s as Snap & { runbook_stats?: RunbookStatsView }).runbook_stats;
function runbookGrowthHTML(stats: RunbookStatsView | undefined, term: string, open: string): string {
  if (!stats) return '';
  const tab = (id: string, cls: string, n: number, label: string) => `<button type="button" class="rb-kpi ${cls}" data-act="rb-tab" data-id="${id}" aria-expanded="${open === id ? 'true' : 'false'}"><b>${num0(n)}</b><span>${label}</span></button>`;
  const limits = (rule: { path_prefixes?: string[]; tags?: string[] }) => `${rule.path_prefixes?.length ? `<span>路径 ${esc(rule.path_prefixes.join('、'))}</span>` : ''}${rule.tags?.length ? `<span>标签 ${esc(rule.tags.join('、'))}</span>` : ''}`;
  const ruleRows = (stats.rules ?? []).map((rule) => `<li class="rb-item"><code>${esc(rule.id)}</code><span>触发 ${esc(rule.trigger)}</span><span>动作 ${esc(rule.action)}</span><span>上限 ${rule.max_auto ?? '不限'}</span>${limits(rule)}<em class="cap-badge ${rule.enabled ? 'enforce' : 'advisory'}">${rule.enabled ? '已启用' : '已停用'}</em>${rule.note ? `<span>${esc(rule.note)}</span>` : ''}</li>`).join('');
  const hitRows = (stats.recent_hits ?? []).map((hit) => `<li class="rb-item"><code>${esc(hit.ticket_id)}</code><span>${esc(hit.rule_id || '—')}</span><span>${esc(hit.action || hit.trigger || '—')}</span><time>${esc(hit.created_at)}</time><span>${esc(hit.summary)}</span></li>`).join('');
  const candRows = (stats.candidates ?? []).map((rule) => `<li class="rb-item"><code>${esc(rule.id)}</code><span>触发 ${esc(rule.trigger)}</span><span>动作 ${esc(rule.action)}</span><span>上限 ${rule.max_auto ?? '不限'}</span>${rule.note ? `<span>${esc(rule.note)}</span>` : ''}</li>`).join('');
  const body = open === 'rules'
    ? `<p class="rb-redline">凭据/安全/破坏性红线永留人工</p>${ruleRows ? `<ul class="rb-list">${ruleRows}</ul>` : '<p class="empty">尚无已生效规则</p>'}`
    : open === 'hits'
      ? (hitRows ? `<ul class="rb-list">${hitRows}</ul>` : '<p class="empty">尚无免打断命中。规则生效后，最近的自动免打断会留在这里。</p>')
      : open === 'cands'
        ? `${candRows ? `<ul class="rb-list">${candRows}</ul>` : '<p class="empty">尚无待沉淀候选</p>'}<p class="rb-hint">在主对话确认后由虎符参谋写入 ~/.hufu/runbook.json，看板保持纯只读</p>`
        : '';
  return `<section class="rt-box runbook-box">${sectionHead('RUNBOOK · 人工授权沉淀', `${term}成长轨迹`, '<span class="rb-guard">红线永留人工</span>')}<div class="rb-kpi-grid">${tab('rules', '', stats.rules_count, '已生效规则')}${tab('hits', 'ok', stats.auto_hits, '累计免打断')}${tab('cands', 'accent', stats.pending_candidates, '待沉淀候选')}</div>${body ? `<div class="rb-drawer">${body}</div>` : ''}<p class="rb-note">${esc(term)}规则数 ${num0(stats.rules_count)} · 累计为你自动免打断 ${num0(stats.auto_hits)} 次 · 待沉淀候选 ${num0(stats.pending_candidates)} 条</p></section>`;
}
export function policyHTML(s: Snap, rawCfgOpen: boolean, t: Translate, showDrafts = false, rbOpen = ''): string {
  const capPct = num0(s.routing?.soft_cap_pct, 80), coding = s.executors?.coding ?? [], review = s.executors?.review ?? [];
  const weight = typeof s.routing?.urgent_weight_exp === 'number' ? s.routing.urgent_weight_exp : 1;
  const hasTelPools = Boolean(s.telemetry?.pools && Object.keys(s.telemetry.pools).length > 0);
  const weightRow = hasTelPools ? `<div class="spec-row"><span class="spec-k">权重</span><span class="spec-v">紧急指数 ${esc(String(weight))} · 软顶 ${capPct}%</span></div>` : '';
  const codingTiers = `<div class="spec-list">${tierLine('梯队一', s.executors?.coding_tiers?.tier1)}${tierLine('梯队二', s.executors?.coding_tiers?.tier2)}${tierLine('压轴', s.executors?.coding_tiers?.escalation)}${weightRow}</div>`;
  const reviewTiers = `<div class="spec-list">${tierLine('把关一', s.executors?.review_tiers?.tier1)}${tierLine('把关二', s.executors?.review_tiers?.tier2)}</div>`;
  const slots = (s.slots ?? []).map((slot) => `<article class="slot-card"><div class="slot-hd"><span class="ov-chip" title="编排模板">编排模板 · ${esc(slot.label)}</span><small>${slot.overflow_to_ssh ? '可溢出 SSH' : '仅本机'}</small></div>${slotStepsHTML(slot)}${slot.summary ? `<p>${clean(slot.summary)}</p>` : ''}</article>`).join('');
  const capsules = s.capsules ?? [];
  const draft = (capsule: (typeof capsules)[number]) => capsule.status === 'draft' && num0(capsule.verified_saves) === 0;
  const visible = capsules.filter((capsule) => showDrafts || !draft(capsule));
  const hidden = capsules.filter(draft).length;
  const rules = visible.map((capsule) => `<article class="capsule-card" data-mode="${ruleMode(capsule)}"><div class="cap-hd"><b>${esc(capsule.title || capsule.summary || capsule.capsule_id)}</b><span class="cap-badge ${ruleMode(capsule)}">${esc(ruleStatus(capsule))} · ${ruleModeLabel(capsule)}</span></div>${capsule.summary && capsule.summary !== capsule.title ? `<p>${clean(capsule.summary)}</p>` : ''}</article>`).join('');
  const { runbook: runbookTerm, capsules: capsuleTerm, counsel: counselTerm } = uiTerms(s);
  const growth = runbookGrowthHTML(runbookOf(s), runbookTerm, rbOpen);
  const codeHint = hasTelPools ? '按梯队 + 评分 + 额度路由' : '原生 CLI 梯队直驱 · 无需外部额度';
  const counselVal = s.counsel_active === false ? '已关闭（用户层 display.counsel_active: false）' : '默认开启（用户层可设 display.counsel_active: false 关闭）';
  return `<article class="paper-card"><div class="pol-hd"><h3>${esc(t('whoCodes'))}</h3><span class="pol-hint">${codeHint}</span></div>${codingTiers}<div class="route-list">${routePolicyHTML(s, coding, s.policy?.coding_pin, s.busy_executors, s.telemetry, capPct)}</div></article><article class="paper-card"><div class="pol-hd"><h3>${esc(t('whoReviews'))}</h3><span class="pol-hint">严禁同族自审</span></div>${reviewTiers}<div class="route-list">${routePolicyHTML(s, review, s.policy?.review_pin, s.busy_executors, s.telemetry, capPct)}</div></article>${growth}<section class="rt-box">${sectionHead('CAPSULES · 实战沉淀避坑', `${capsuleTerm}与护栏`)}<div class="capsule-list">${rules || '<p class="empty">暂无经验规则</p>'}</div>${hidden ? `<button type="button" class="text-link" data-act="draft-caps">${showDrafts ? '折叠零样本草稿' : `展开零样本草稿 (${hidden})`}</button>` : ''}</section><article class="paper-card"><div class="pol-hd"><h3>${esc(t('policyTitle'))}</h3></div><div class="spec-list"><div class="spec-row"><span class="spec-k">代码仓</span><span class="spec-v">${esc(TRACK[s.tracker_kind ?? 'auto'])}</span></div><div class="spec-row"><span class="spec-k">复核策略</span><span class="spec-v">${esc(MODE[s.workflow?.review_mode ?? 'single'])}</span></div><div class="spec-row"><span class="spec-k">自动合入</span><span class="spec-v">${s.auto_merge ? '全绿自动合入' : '等待人工确认'}</span></div><div class="spec-row"><span class="spec-k">自动清理</span><span class="spec-v">${s.gc_auto_delete ? '安全回收工作树' : '手动确认清理'}</span></div><div class="spec-row"><span class="spec-k">${esc(counselTerm)}</span><span class="spec-v">${counselVal}</span></div></div><button type="button" class="dim-toggle" data-act="rawcfg">${rawCfgOpen ? '收起原始配置 ▴' : '查看原始配置 ▸'}</button><div class="acc ${rawCfgOpen ? 'open' : ''}"><div class="acc-in"><pre class="raw-cfg">${esc(JSON.stringify({ workflow: s.workflow, routing: s.routing, policy: s.policy }, null, 2))}</pre></div></div></article><section class="rt-box">${sectionHead('官方内置预设 · 写集防撞与错峰端口', '编排模板')}<div class="slot-grid">${slots || '<p class="empty">暂无编排模板</p>'}</div></section>`;
}
