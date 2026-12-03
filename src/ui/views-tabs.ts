import type { ModelScoreDay as Day, ModelScoreItem as Model } from '../types.ts';
import {
  ACTIVE, HOLD, HOT, MODE, TRACK, bulletinTodayOf, clamp, clean, contextBand, dur, elapsedHtml, esc, execPill,
  historyTicketCount, hostTxt, mark, num, num0, planMemberIds, poolFor, rawTitle, resetTxt, stLabel, taskEffectsHTML, taskVisualClass, todayWorkloadHTML, uiTerms,
  type Lang, type Row, type Snap, type Stream, type Translate,
} from './views.ts';

export type RuntimeOptions = { lang: Lang; openTasks: ReadonlySet<string>; taskDetailHTML: (row: Row) => string; streamId: string | null; showHistory?: boolean; progressTicket?: string | null };
const sectionHead = (kicker: string, title: string, aside = '') => `<div class="rt-box-hd"><span>${kicker ? `<small>${esc(kicker)}</small>` : ''}<b>${esc(title)}</b></span>${aside}</div>`;
const coreState = (state: string) => state === 'merged' ? 'core-merged' : state === 'reviewing' ? 'core-reviewing' : HOT.has(state) ? 'core-running' : state === 'failed' ? 'core-err' : 'core-queued';
const unfinished = (row: Row) => row.state !== 'merged' && row.state !== 'stopped';

function eliminationHTML(s: Snap, rows: Row[], { lang, showHistory, progressTicket, taskDetailHTML }: RuntimeOptions): string {
  const merged = rows.filter((row) => row.state === 'merged').length;
  const members = planMemberIds(s);
  const shown = showHistory || !members ? rows : rows.filter((row) => members.has(row.id) || unfinished(row));
  const selected = shown.find((row) => row.id === progressTicket);
  const detail = selected ? `<div><b>${clean(rawTitle(selected.title))}</b>${taskDetailHTML(selected)}</div>` : '';
  const lane = (host: 'local' | 'remote', list: Row[]) => `<div class="elimination-lane"><span>${host === 'local' ? '本机' : '远端'}</span><div class="dual-grid host-${host}">${list.map((row) => `<button type="button" class="dual-cell host-${host} ${taskVisualClass(row)}" data-act="progress-ticket" data-id="${esc(row.id)}" aria-expanded="${row === selected}" title="${esc(`${row.id} · ${rawTitle(row.title)} · ${stLabel(row.state, lang)}`)}"><span class="dc-core ${coreState(row.state)}"></span></button>`).join('') || '<i class="slot-empty">待命</i>'}</div></div>`;
  const historyN = historyTicketCount(s);
  const toggle = showHistory || historyN > 0 ? `<button type="button" class="text-link" data-act="pan-history" aria-pressed="${Boolean(showHistory)}">${showHistory ? '仅当前计划' : `含历史 (+${historyN})`}</button>` : '';
  return `<section class="matrix-panel">${sectionHead('', '任务进度', toggle)}<div class="elim-progress"><span style="width:${rows.length ? Math.round(merged * 100 / rows.length) : 0}%"></span></div>${lane('local', shown.filter((row) => row.host === 'local'))}${lane('remote', shown.filter((row) => row.host !== 'local'))}<div class="mp-legend"><span>已合 ${merged} / 共 ${rows.length}</span><span>${esc(lang === 'zh' ? '颜色表示状态，已合格不再写字' : 'Color marks state')}</span></div>${detail}</section>`;
}

function liveMonitorHTML(opts: RuntimeOptions, rows: Row[]): string {
  const live = rows.filter((row) => ACTIVE.has(row.state) || HOLD.has(row.state) || row.state === 'ready_to_merge');
  const list = live.slice(0, 8).map((row) => {
    const open = opts.openTasks.has(row.id);
    return `<article class="fly-item ${taskVisualClass(row)}"><button type="button" data-act="detail" data-id="${esc(row.id)}" aria-expanded="${open}">${taskEffectsHTML(row)}<span class="fly-top"><code>${esc(row.id)}</code><b>${clean(rawTitle(row.title))}</b><i>${esc(stLabel(row.state, opts.lang))}</i></span><span class="fly-meta">${mark(row.executor)}${esc(execPill(row.executor, row.mv, row.th))} · ${esc(hostTxt(row.host))}</span></button>${open ? opts.taskDetailHTML(row) : ''}</article>`;
  }).join('');
  return `<section class="rt-box">${sectionHead('', '运行中任务', `<span class="live-count">${live.length} 执行中</span>`)}<div class="fly-list">${list || '<p class="empty">当前没有执行中的任务。</p>'}</div></section>`;
}

function quotaLabel(s: Snap): string {
  const configured = Boolean(s.telemetry && Object.keys(s.telemetry.pools ?? {}).length);
  const named = (s.telemetry?.source_label || s.telemetry_source_label || '').trim();
  if (!configured) return named || '未接入额度计量';
  return named || '外部额度池';
}
function quotaHTML(s: Snap): string {
  const pools = Object.values(s.telemetry?.pools ?? {});
  const title = quotaLabel(s);
  if (!pools.length) return `<p class="quota-empty">${esc(title)}</p>`;
  return `<div class="orca-quotas"><div class="quota-title">${esc(title)} <small>${s.telemetry?.stale ? '缓存' : '实时'}</small></div>${pools.map((pool) => {
    const used = pool.used_pct;
    return `<div class="orca-row"><span>${esc(pool.pool)}</span><div class="quota-track"><i class="${used != null && used >= num0(pool.cap_pct, 80) ? 'hot' : ''}" style="width:${clamp(used ?? 0)}%"></i></div><b>${used == null ? '—' : `${num(used)}%`}</b><small>${esc(resetTxt(pool.hours_to_reset))}</small></div>`;
  }).join('')}</div>`;
}

function capacityHTML(s: Snap, rows: Row[]): string {
  const active = rows.filter((row) => HOT.has(row.state));
  const ids = new Set<string>();
  if (s.host_health?.host) ids.add(s.host_health.host);
  for (const row of rows) if (row.host) ids.add(row.host);
  for (const live of Object.values(s.busy_executors ?? {})) if (live.host) ids.add(live.host);
  if (!ids.size) ids.add('local');
  const cards = [...ids].map((id) => {
    const health = s.host_health?.host === id ? s.host_health : null;
    const flying = rows.filter((row) => row.host === id && HOT.has(row.state));
    const pips = flying.slice(0, 32).map((row) => `<i class="s-pip ${id === 'local' ? 'busy-loc' : 'busy-rem'}" title="${esc(row.id)}"></i>`).join('') || '<i class="s-pip"></i>';
    const load = health?.load1 != null ? `负载 ${num(health.load1)}` : '负载 —';
    const mem = health ? `内存 ${num(health.mem_used_pct)}%` : '内存 —';
    const inflight = health && typeof health.in_flight === 'number' ? health.in_flight : flying.length;
    return `<article class="capacity-slot host-slot"><div><b>${esc(hostTxt(id))}</b><small>并发槽 ${esc(String(inflight))} · ${esc(load)} · ${esc(mem)}</small></div><div class="slot-pips">${pips}</div><span>在飞 ${flying.length}</span></article>`;
  }).join('');
  return `<section class="rt-box">${sectionHead('', '执行主机与并发', `<span>${active.length} 执行中</span>`)}<div class="capacity-list">${cards}</div>${quotaHTML(s)}</section>`;
}

export function routeStagesHTML(rows: Row[], selected: string | null): string {
  const ids = [...new Set(rows.map((row) => row.streamId))];
  const streams: Stream[] = ids.length ? ids.map((id) => ({ id, label: id === 'default' ? '主干路线' : id })) : [{ id: 'default', label: '主干路线' }];
  const cards = streams.map((stream) => {
    const list = rows.filter((row) => row.streamId === stream.id), done = list.filter((row) => row.state === 'merged').length;
    const waves = [...new Set(list.map((row) => row.wave))].sort((a, b) => a - b);
    const nodes = waves.map((wave) => {
      const group = list.filter((row) => row.wave === wave), complete = group.every((row) => row.state === 'merged');
      return `<span class="sw-node-pill ${complete ? 'wn-done' : group.some((row) => HOT.has(row.state)) ? 'wn-act' : ''}">W${wave} · ${group.filter((row) => row.state === 'merged').length}/${group.length}</span>`;
    }).join('<i class="sw-connector"></i>');
    return `<button type="button" class="camp-stage-card ${done === list.length && list.length ? 'st-completed' : list.some((row) => HOT.has(row.state)) ? 'st-executing' : 'st-planning'} ${selected === stream.id ? 'on' : ''}" data-act="ov-stream" data-stream="${esc(stream.id)}" data-pan-focus="${esc(stream.id)}"><span class="csc-top"><i class="stage-crest">${esc(stream.id)}</i><b>${esc(stream.label)}</b><em>${done}/${list.length}</em></span><span class="stage-wave-nodes">${nodes || '<span class="sw-node-pill">等待工单</span>'}</span><span class="stage-energy-bar"><i style="width:${list.length ? Math.round(done * 100 / list.length) : 0}%"></i></span></button>`;
  }).join('');
  return `<section class="rt-box route-stages">${sectionHead('', '路线推进')}<div class="stage-grid">${cards}</div></section>`;
}

export function runtimeHTML(s: Snap, rows: Row[], opts: RuntimeOptions): string {
  const active = rows.filter((row) => ACTIVE.has(row.state)).length, ready = rows.filter((row) => row.state === 'ready_to_merge').length;
  const merged = rows.filter((row) => row.state === 'merged').length, today = bulletinTodayOf(s);
  const total = typeof s.events_total === 'number' ? s.events_total : (s.bulletin_total ?? (s.bulletin ?? []).length);
  return `<div class="rt-kpi-grid"><div class="rt-kpi"><b>${active}</b><span>执行中</span></div><div class="rt-kpi"><b>${ready}</b><span>待合入</span></div><div class="rt-kpi"><b>${merged}</b><span>已合入</span></div><div class="rt-kpi" title="累计 ${num0(total)} 条"><b>${today}</b><span>今日战报</span></div></div>${eliminationHTML(s, rows, opts)}${liveMonitorHTML(opts, rows)}${capacityHTML(s, rows)}`;
}

export function guardDockHTML(s: Snap, docButtons: string, open: boolean): string {
  const guard = s.guard ?? {}, reanchors = num0(guard.reanchors), debt = num0(guard.prior_debt);
  const ctxTok = typeof guard.context_tokens === 'number' && guard.context_tokens > 0 ? guard.context_tokens : null;
  const band = contextBand(guard, num0(guard.compactions), ctxTok);
  const state = s.state_doc?.lines?.slice(0, 10).join('\n') || '展开后可只读查看会话状态。';
  const status = debt > 0 ? '待收口' : band.level === 'critical' ? '临界' : band.level === 'warn' ? '注意' : '平稳';
  return `<section class="guard-anchor-box guard-slim ${open ? 'open' : ''}"><div class="guard-slim-row"><button type="button" class="guard-anchor-head" data-act="guard-toggle" aria-expanded="${open}"><span class="green-dot"></span><span><small>会话状态</small><b>${status} · 重锚 ${reanchors} · 待收口 ${debt}</b></span><i>${open ? '▴' : '▾'}</i></button><span class="guard-doc-actions">${docButtons}</span></div>${open ? `<div class="acc open"><div class="acc-in"><div class="guard-drawer-wrap"><pre class="state-doc-glance">${esc(state)}</pre></div></div></div>` : ''}</section>`;
}

const ticketTone = (state: string) => state === 'merged' ? 'done' : state === 'reviewing' ? 'review' : HOT.has(state) ? 'live' : HOLD.has(state) || state === 'failed' ? 'alert' : 'idle';

function streamCard(s: Snap, id: string, label: string, summary: string | undefined, rows: Row[]): string {
  const found = (s.streams ?? []).find((stream) => stream.id === id);
  const own = rows.filter((r) => r.streamId === id);
  const total = num0(found?.total, own.length), merged = num0(found?.merged, own.filter((r) => r.state === 'merged').length);
  const pct = total ? Math.round(merged * 100 / total) : 0;
  const waveNums = [...new Set(own.map((r) => r.wave))].sort((a, b) => a - b);
  const wavePills = waveNums.map((w) => {
    const group = own.filter((r) => r.wave === w);
    const done = group.filter((r) => r.state === 'merged').length;
    return `<span class="sw-node-pill ${done === group.length ? 'wn-done' : group.some((r) => HOT.has(r.state)) ? 'wn-act' : ''}">W${w} · ${done}/${group.length}</span>`;
  }).join('<i class="sw-connector"></i>');
  return `<article class="plan-stream-card"><div class="psc-hd"><span class="spec-k">${esc(id)}</span><b>${esc(label)}</b><em>${merged}/${total} · ${pct}%</em><button type="button" class="text-link" data-act="ov-stream" data-stream="${esc(id)}">聚焦沙盘 ↗</button></div>${summary ? `<p class="psc-sum">${clean(summary)}</p>` : ''}<span class="stage-energy-bar stream-bar"><i style="width:${pct}%"></i></span>${wavePills ? `<div class="stage-wave-nodes">${wavePills}</div>` : ''}</article>`;
}

export function planHTML(s: Snap, allRows: Row[] = []): string {
  const plan = s.plan, waves = Object.entries(plan?.wave_slots ?? {});
  const members = planMemberIds(s);
  const planRows = members ? allRows.filter((r) => members.has(r.id)) : allRows;
  const planDone = planRows.filter((r) => r.state === 'merged').length;
  const planPct = planRows.length ? Math.round(planDone * 100 / planRows.length) : 0;
  const historyN = historyTicketCount(s);
  const rules = (s.capsules ?? []).filter((capsule) => capsule.status !== 'draft' || num0(capsule.verified_saves) > 0).length;
  const drafts = (s.capsules ?? []).length - rules;
  const bind = plan?.tracker_binding;
  const metaBadge = [plan?.campaign_id ? `计划 ${plan.campaign_id}` : '', bind?.mode, plan?.milestone ? `Milestone ${plan.milestone}` : ''].filter(Boolean).join(' · ');
  const streamList = (plan?.streams?.length ? plan.streams : (s.streams ?? [])).map((stream) =>
    streamCard(s, stream.id, stream.label || stream.id, stream.summary, planRows),
  ).join('') || '<p class="empty">暂无分路线资料。</p>';
  const waveList = waves.map(([wave, raw]) => {
    const slot = typeof raw === 'string' ? { label: raw, summary: '', slot_id: '' } : raw;
    const wNum = Number(wave);
    const wRows = Number.isFinite(wNum) ? planRows.filter((r) => r.wave === wNum) : [];
    const chips = wRows.map((r) => `<button type="button" class="plan-tk-chip ${ticketTone(r.state)}" data-act="pan-ticket" data-id="${esc(r.id)}" title="${esc(rawTitle(r.title))}"><code>${esc(r.id)}</code></button>`).join('');
    return `<article class="plan-wave-card"><div class="pwc-hd"><b>波次 ${esc(wave)} · ${esc(slot.label || slot.slot_id || '未命名')}</b>${slot.slot_id ? `<span class="stage-crest">${esc(slot.slot_id)}</span>` : ''}</div>${slot.summary ? `<p>${clean(slot.summary)}</p>` : ''}${chips ? `<div class="plan-tk-row">${chips}</div>` : ''}</article>`;
  }).join('') || '<p class="empty">暂无波次安排。</p>';
  const historyCard = historyN > 0
    ? `<section class="rt-box plan-hist-box">${sectionHead('', '历史归档批次', `<button type="button" class="text-link" data-act="pan-history">在沙盘切换查看 (+${historyN}) ↗</button>`)}<p class="psc-sum">当前计划外另有 ${historyN} 条历史工单，默认折叠以保持视野清爽，点击右上角即可在沙盘展开对照。</p></section>`
    : '';
  return `<div class="plan-page"><div class="plan-hero"><small>${esc(metaBadge || '独立计划书 · 只读')}</small><h2>${esc(plan?.goal || '尚未登记当前计划')}</h2>${planRows.length ? `<div class="plan-hero-prog"><span>当前计划进度 ${planDone}/${planRows.length} (${planPct}%)</span><span class="stage-energy-bar"><i style="width:${planPct}%"></i></span></div>` : ''}<p>${esc(plan?.doc || '纵向「路线」按业务模块拆分，横向「波次」按依赖节拍推进；点击任意票号可查详情。')}</p><div class="plan-actions"><button type="button" class="launch-btn" data-act="wizard-open">30 秒发车向导</button><button type="button" class="ov-chip" data-act="plan-preview">计划书只读预览</button></div></div><section class="rt-box">${sectionHead('STREAM · 按业务模块', '路线进度')}<div class="plan-stream-list">${streamList}</div></section><section class="rt-box">${sectionHead('WAVE · 按依赖节拍', '波次安排')}<div class="plan-wave-list">${waveList}</div></section>${historyCard}<p class="empty">经验规则 ${rules} 条${drafts ? ` · 零样本草稿 ${drafts} 条已折叠，见策略页` : ''}</p></div>`;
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
  return `<div class="score-kpi-grid"><div class="score-kpi"><span>首过率</span><b>${day?.runs ? `${num(day.first_pass)}%` : '—'}</b></div><div class="score-kpi"><span>3单稳态 Pass^3</span><b>${pct(pass3)}</b></div><div class="score-kpi"><span>净拦截</span><b>${pct(intercept)}</b></div><div class="score-kpi"><span>单票均耗</span><b>${cost == null ? '—' : `$${cost.toFixed(2)}`}</b></div></div>`;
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
  return `<article class="score-row score-card-clean"><div class="sc-r1"><div class="sc-left">${mark(model.executor || model.id)}<span class="sc-name">${esc(model.id)}</span><span class="sc-role">${esc(model.role)}</span></div><div class="sc-right"><span class="sc-num ${scoreCls}">${model.runs ? num(model.score) : '—'}</span></div></div><div class="sc-human">完成 ${model.runs} 次 · 首过 ${num(model.first_pass_rate ?? 0)}% · 净拦截 ${finite(model.net_intercept_rate) ? `${num(model.net_intercept_rate)}%` : '—'} · 均耗 ${dur(model.avg_dur_s)}</div><div class="acc ${open ? 'open' : ''}"><div class="acc-in"><div class="dim-grid">${bars}</div></div></div><button type="button" class="dim-toggle" data-act="sdim" data-id="${esc(model.id)}">${open ? '收起四维构成条 ▴' : '展开四维构成条 ▸'}</button></article>`;
}
export function scoreHTML(s: Snap, rows: Row[], state: ScoreState): string {
  const days = daysOf(s, state.scoreHost), day = selectedDay(s, state), raw = day?.models ?? [];
  let models = state.scoreMode === 'executor' ? mergeModels(raw) : raw.filter((model) => !model.legacy || state.showLegacy);
  if (state.scoreMode === 'version' && raw.some((model) => !model.legacy) && !state.showLegacy) models = raw.filter((model) => !model.legacy);
  const bars = days.map((item) => `<button type="button" class="day-btn ${item.key === day?.key ? 'on' : ''}" data-act="day" data-key="${item.live ? 'live' : esc(item.key)}"><span class="day-val">${item.runs ? num(item.avg) : '—'}</span><span class="day-col"><span class="day-fill ${item.avg >= 90 ? 'tier-ok' : item.avg >= 75 ? 'tier-warn' : 'tier-err'}" style="height:${Math.max(8, clamp(item.avg))}%"></span></span><span class="day-lbl">${item.live ? '今日' : esc(item.label)}</span></button>`).join('');
  const hosts = s.scorecard_by_host ? [{ key: 'all', label: '全部' }, { key: 'local', label: '本机' }, ...Object.keys(s.scorecard_by_host).filter((key) => key !== 'all' && key !== 'local').map((key) => ({ key, label: key }))] : [];
  const empty = state.scoreHost !== 'all' && !days.some((item) => item.runs > 0) ? '该执行主机暂无样本' : '这一天还没有模型样本。';
  // Four-dimension bars show by default; toggling a model id in openDims folds/unfolds that card.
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
type PolicySnap = Snap & { runbook_stats?: { rules_count: number; auto_hits: number; pending_candidates: number } };
export function policyHTML(s: PolicySnap, rawCfgOpen: boolean, t: Translate, showDrafts = false): string {
  const capPct = num0(s.routing?.soft_cap_pct, 80), coding = s.executors?.coding ?? [], review = s.executors?.review ?? [];
  const weight = typeof s.routing?.urgent_weight_exp === 'number' ? s.routing.urgent_weight_exp : 1;
  const codingTiers = `<div class="spec-list">${tierLine('梯队一', s.executors?.coding_tiers?.tier1)}${tierLine('梯队二', s.executors?.coding_tiers?.tier2)}${tierLine('压轴', s.executors?.coding_tiers?.escalation)}<div class="spec-row"><span class="spec-k">权重</span><span class="spec-v">紧急指数 ${esc(String(weight))} · 软顶 ${capPct}%</span></div></div>`;
  const reviewTiers = `<div class="spec-list">${tierLine('把关一', s.executors?.review_tiers?.tier1)}${tierLine('把关二', s.executors?.review_tiers?.tier2)}</div>`;
  const slots = (s.slots ?? []).map((slot) => `<article class="slot-card"><div class="slot-hd"><span class="ov-chip" title="编排模板">编排模板 · ${esc(slot.label)}</span><small>并行 ${num0(slot.max_parallel, 1)} · ${slot.overflow_to_ssh ? '可溢出 SSH' : '仅本机'}</small></div>${slot.summary ? `<p>${clean(slot.summary)}</p>` : ''}</article>`).join('');
  const capsules = s.capsules ?? [];
  const draft = (capsule: (typeof capsules)[number]) => capsule.status === 'draft' && num0(capsule.verified_saves) === 0;
  const visible = capsules.filter((capsule) => showDrafts || !draft(capsule));
  const hidden = capsules.filter(draft).length;
  const rules = visible.map((capsule) => `<article class="capsule-card" data-mode="${ruleMode(capsule)}"><div class="cap-hd"><b>${esc(capsule.title || capsule.summary || capsule.capsule_id)}</b><span class="cap-badge ${ruleMode(capsule)}">${esc(ruleStatus(capsule))} · ${ruleModeLabel(capsule)}</span></div>${capsule.summary && capsule.summary !== capsule.title ? `<p>${clean(capsule.summary)}</p>` : ''}</article>`).join('');
  const stats = s.runbook_stats, { runbook: runbookTerm, capsules: capsuleTerm } = uiTerms(s);
  const growth = stats
    ? `<section class="rt-box runbook-box">${sectionHead('RUNBOOK · 人工授权沉淀', `${runbookTerm}成长轨迹`, '<span class="rb-guard">红线永留人工</span>')}<div class="rb-kpi-grid"><div class="rb-kpi"><b>${num0(stats.rules_count)}</b><span>已生效规则</span></div><div class="rb-kpi ok"><b>${num0(stats.auto_hits)}</b><span>累计免打断</span></div><div class="rb-kpi accent"><b>${num0(stats.pending_candidates)}</b><span>待沉淀候选</span></div></div><p class="rb-note">${esc(runbookTerm)}规则数 ${num0(stats.rules_count)} · 累计为你自动免打断 ${num0(stats.auto_hits)} 次 · 待沉淀候选 ${num0(stats.pending_candidates)} 条</p></section>`
    : '';
  return `<article class="paper-card"><div class="pol-hd"><h3>${esc(t('whoCodes'))}</h3></div>${codingTiers}<div class="route-list">${routePolicyHTML(s, coding, s.policy?.coding_pin, s.busy_executors, s.telemetry, capPct)}</div></article><article class="paper-card"><div class="pol-hd"><h3>${esc(t('whoReviews'))}</h3><span class="pol-hint">严禁同族自审</span></div>${reviewTiers}<div class="route-list">${routePolicyHTML(s, review, s.policy?.review_pin, s.busy_executors, s.telemetry, capPct)}</div></article>${growth}<section class="rt-box">${sectionHead('CAPSULES · 实战沉淀避坑', `${capsuleTerm}与护栏`)}<div class="capsule-list">${rules || '<p class="empty">暂无经验规则</p>'}</div>${hidden ? `<button type="button" class="text-link" data-act="draft-caps">${showDrafts ? '折叠零样本草稿' : `展开零样本草稿 (${hidden})`}</button>` : ''}</section><article class="paper-card"><div class="pol-hd"><h3>${esc(t('policyTitle'))}</h3></div><div class="spec-list"><div class="spec-row"><span class="spec-k">代码仓</span><span class="spec-v">${esc(TRACK[s.tracker_kind ?? 'auto'])}</span></div><div class="spec-row"><span class="spec-k">复核策略</span><span class="spec-v">${esc(MODE[s.workflow?.review_mode ?? 'single'])}</span></div><div class="spec-row"><span class="spec-k">自动合入</span><span class="spec-v">${s.auto_merge ? '全绿自动合入' : '等待人工确认'}</span></div><div class="spec-row"><span class="spec-k">自动清理</span><span class="spec-v">${s.gc_auto_delete ? '安全回收工作树' : '手动确认清理'}</span></div></div><button type="button" class="dim-toggle" data-act="rawcfg">${rawCfgOpen ? '收起原始配置 ▴' : '查看原始配置 ▸'}</button><div class="acc ${rawCfgOpen ? 'open' : ''}"><div class="acc-in"><pre class="raw-cfg">${esc(JSON.stringify({ workflow: s.workflow, routing: s.routing, policy: s.policy }, null, 2))}</pre></div></div></article><section class="rt-box">${sectionHead('官方内置预设 · 纯声明式', '编排模板')}<div class="slot-grid">${slots || '<p class="empty">暂无编排模板</p>'}</div></section>`;
}
