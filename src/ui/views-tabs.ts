import type { ModelScoreDay as Day, ModelScoreItem as Model } from '../types.ts';
import {
  ACTIVE, HOLD, HOT, MODE, TRACK, bulletinTodayOf, clamp, clean, contextBand, dur, elapsedHtml, esc, execPill,
  hostTxt, mark, num, num0, poolFor, rawTitle, resetTxt, stLabel, taskEffectsHTML, taskVisualClass, todayWorkloadHTML,
  type Lang, type Row, type Snap, type Stream, type Translate,
} from './views.ts';

export type RuntimeOptions = { lang: Lang; openTasks: ReadonlySet<string>; taskDetailHTML: (row: Row) => string; streamId: string | null };
const sectionHead = (kicker: string, title: string, aside = '') => `<div class="rt-box-hd"><span><small>${esc(kicker)}</small><b>${esc(title)}</b></span>${aside}</div>`;
const coreState = (state: string) => state === 'merged' ? 'core-merged' : state === 'reviewing' ? 'core-reviewing' : HOT.has(state) ? 'core-running' : state === 'failed' ? 'core-err' : 'core-queued';

function eliminationHTML(rows: Row[], lang: Lang): string {
  const merged = rows.filter((row) => row.state === 'merged').length;
  const combo = Math.max(0, merged);
  const lane = (host: 'local' | 'remote', list: Row[]) => `<div class="elimination-lane"><span>${host === 'local' ? '本机战线' : 'SSH 战线'}</span><div class="dual-grid host-${host}">${list.map((row) => `<button type="button" class="dual-cell host-${host} ${taskVisualClass(row)}" data-act="focus-task" data-id="${esc(row.id)}" title="${esc(`${row.id} · ${rawTitle(row.title)}`)}"><span class="dc-core ${coreState(row.state)}">${row.state === 'merged' ? '合' : ''}</span></button>`).join('') || '<i class="slot-empty">待命</i>'}</div></div>`;
  return `<section class="matrix-panel">${sectionHead('02 · CRYSTAL MATRIX', '战果消除 · 双层晶格', `<span class="combo-pill">COMBO ×${combo}</span>`)}<div class="elim-progress"><span style="width:${rows.length ? Math.round(merged * 100 / rows.length) : 0}%"></span></div>${lane('local', rows.filter((row) => row.host === 'local'))}${lane('remote', rows.filter((row) => row.host !== 'local'))}<div class="mp-legend"><span>已合 ${merged} / 共 ${rows.length}</span><span>${esc(lang === 'zh' ? '蓝：本机 · 橙：远端 · 紫：审校' : 'Blue local · Amber SSH · Violet review')}</span></div></section>`;
}

function liveMonitorHTML(opts: RuntimeOptions, rows: Row[]): string {
  const live = rows.filter((row) => ACTIVE.has(row.state) || HOLD.has(row.state) || row.state === 'ready_to_merge');
  const list = live.slice(0, 8).map((row) => {
    const open = opts.openTasks.has(row.id);
    return `<article class="fly-item ${taskVisualClass(row)}"><button type="button" data-act="detail" data-id="${esc(row.id)}" aria-expanded="${open}">${taskEffectsHTML(row)}<span class="fly-top"><code>${esc(row.id)}</code><b>${clean(rawTitle(row.title))}</b><i>${esc(stLabel(row.state, opts.lang))}</i></span><span class="fly-meta">${mark(row.executor)}${esc(execPill(row.executor, row.mv, row.th))} · ${esc(hostTxt(row.host))}</span></button>${open ? opts.taskDetailHTML(row) : ''}</article>`;
  }).join('');
  return `<section class="rt-box">${sectionHead('03 · LIVE MONITOR', '实时在飞监视器', `<span class="live-count">${live.length} 在飞</span>`)}<div class="fly-list">${list || '<p class="empty">当前无在飞任务，算力池待命。</p>'}</div></section>`;
}

function quotaHTML(s: Snap): string {
  const pools = Object.values(s.telemetry?.pools ?? {});
  if (!pools.length) return '<p class="quota-empty">Orca 额度水位：未配置遥测，展示健康准入与配置槽位。</p>';
  return `<div class="orca-quotas"><div class="quota-title">内置本机 / SSH Orca 额度水位 <small>${esc(s.telemetry?.source ?? '')}${s.telemetry?.stale ? ' · 缓存' : ''}</small></div>${pools.map((pool) => {
    const used = pool.used_pct;
    return `<div class="orca-row"><span>${esc(pool.pool)}</span><div class="quota-track"><i class="${used != null && used >= num0(pool.cap_pct, 80) ? 'hot' : ''}" style="width:${clamp(used ?? 0)}%"></i></div><b>${used == null ? '—' : `${num(used)}%`}</b><small>${esc(resetTxt(pool.hours_to_reset))}</small></div>`;
  }).join('')}</div>`;
}

function capacityHTML(s: Snap, rows: Row[]): string {
  const slots = s.slots ?? [];
  const active = rows.filter((row) => HOT.has(row.state));
  const live = active.slice(0, 32).map((row) => `<i class="s-pip ${row.host === 'local' ? 'busy-loc' : 'busy-rem'}" title="${esc(row.id)}"></i>`).join('');
  const cards = slots.map((slot) => {
    const total = Math.min(32, Math.max(1, num0(slot.max_parallel, 1)));
    const pips = Array.from({ length: total }, () => '<i class="s-pip"></i>').join('');
    return `<article class="capacity-slot"><div><b>${esc(slot.label)}</b><small>${esc(slot.id)} · ${esc(slot.review_mode || 'standard')}</small></div><div class="slot-pips">${pips}</div><span>并行上限 ${total}</span></article>`;
  }).join('');
  return `<section class="rt-box">${sectionHead('04 · COMPUTE CLUSTER', '算力集群槽位晶格', `<span>${active.length} 在飞</span>`)}<div class="capacity-live"><div class="slot-pips">${live}</div><small>实际在飞仅全集群计数一次；插槽展示声明容量。</small></div><div class="capacity-list">${cards || '<p class="empty">暂无黄金插槽资料。</p>'}</div>${quotaHTML(s)}</section>`;
}

function routeStagesHTML(rows: Row[], selected: string | null): string {
  const ids = [...new Set(rows.map((row) => row.streamId))];
  const streams: Stream[] = ids.length ? ids.map((id) => ({ id, label: id === 'default' ? '主干路线' : id })) : [{ id: 'default', label: '主干路线' }];
  const cards = streams.map((stream) => {
    const list = rows.filter((row) => row.streamId === stream.id), done = list.filter((row) => row.state === 'merged').length;
    const waves = [...new Set(list.map((row) => row.wave))].sort((a, b) => a - b);
    const nodes = waves.map((wave) => {
      const group = list.filter((row) => row.wave === wave), complete = group.every((row) => row.state === 'merged');
      return `<span class="sw-node-pill ${complete ? 'wn-done' : group.some((row) => HOT.has(row.state)) ? 'wn-act' : ''}">W${wave} · ${group.filter((row) => row.state === 'merged').length}/${group.length}</span>`;
    }).join('<i class="sw-connector"></i>');
    return `<button type="button" class="camp-stage-card ${done === list.length && list.length ? 'st-completed' : list.some((row) => HOT.has(row.state)) ? 'st-executing' : 'st-planning'} ${selected === stream.id ? 'on' : ''}" data-act="ov-stream" data-stream="${esc(stream.id)}" data-pan-focus="${esc(stream.id)}"><span class="csc-top"><i class="stage-crest">${esc(stream.id)}</i><b>${esc(stream.label)}</b><em>${done}/${list.length}</em></span><span class="stage-wave-nodes">${nodes || '<span class="sw-node-pill">等待工单</span>'}</span><span class="stage-energy-bar"><i style="width:${list.length ? Math.round(done * 100 / list.length) : 0}%"></i></span>${done === list.length && list.length ? '<span class="stage-mini-seal">合</span>' : ''}</button>`;
  }).join('');
  return `<section class="rt-box route-stages">${sectionHead('05 · ROUTE STAGES', '路线推进关卡卡')}<div class="stage-grid">${cards}</div></section>`;
}

export function runtimeHTML(s: Snap, rows: Row[], opts: RuntimeOptions): string {
  const active = rows.filter((row) => ACTIVE.has(row.state)).length, ready = rows.filter((row) => row.state === 'ready_to_merge').length;
  const merged = rows.filter((row) => row.state === 'merged').length, today = bulletinTodayOf(s);
  return `<div class="rt-kpi-grid"><div class="rt-kpi"><b>${active}</b><span>实时在飞</span></div><div class="rt-kpi"><b>${ready}</b><span>待合入</span></div><div class="rt-kpi"><b>${merged}</b><span>已合战果</span></div><div class="rt-kpi"><b>${today}</b><span>今日战报</span></div></div>${eliminationHTML(rows, opts.lang)}${liveMonitorHTML(opts, rows)}${capacityHTML(s, rows)}${routeStagesHTML(rows, opts.streamId)}`;
}

export function guardDockHTML(s: Snap, docButtons: string, open: boolean): string {
  const guard = s.guard ?? {}, comp = num0(guard.compactions), reanchors = num0(guard.reanchors);
  const tokens = typeof guard.context_tokens === 'number' && guard.context_tokens > 0 ? guard.context_tokens : null;
  const band = contextBand(guard, comp, tokens);
  const state = s.state_doc?.lines?.slice(0, 10).join('\n') || 'STATE.md 可通过上方按钮只读查看。';
  return `<section class="guard-anchor-box ${open ? 'open' : ''}"><button type="button" class="guard-anchor-head" data-act="guard-toggle" aria-expanded="${open}"><span class="green-dot"></span><span><small>全局 STATE 护航抽屉</small><b>主会话防偏移护航</b></span><i>压缩 ${comp} · 重锚 ${reanchors} · ${band.pct}% ${open ? '▴' : '▾'}</i></button><div class="acc ${open ? 'open' : ''}"><div class="acc-in"><div class="guard-drawer-wrap"><div class="merit-strip">压缩重锚功勋条 · 已自动重锚 ${reanchors} 次 · 前轮欠账 ${num0(guard.prior_debt)}</div><div class="guard-doc-actions">${docButtons}</div><pre class="state-doc-glance">${esc(state)}</pre></div></div></div></section>`;
}

export function planHTML(s: Snap): string {
  const plan = s.plan, waves = Object.entries(plan?.wave_slots ?? {});
  return `<div class="plan-page"><div class="plan-hero"><small>独立计划书 · 只读</small><h2>${esc(plan?.goal || '尚未登记当前计划')}</h2><p>${esc(plan?.doc || '由主会话登记计划后，在此查看路线、波次与黄金插槽。')}</p><div class="plan-actions"><button type="button" class="launch-btn" data-act="wizard-open">30 秒发车向导</button><button type="button" class="ov-chip" data-act="plan-preview">计划书只读预览</button></div></div><section class="rt-box">${sectionHead('STREAMS', '业务战线')}<div class="spec-list">${(plan?.streams ?? []).map((stream) => `<div class="spec-row"><span class="spec-k">${esc(stream.id)}</span><span class="spec-v">${esc(stream.label)}${stream.summary ? ` · ${clean(stream.summary)}` : ''}</span></div>`).join('') || '<p class="empty">暂无分路线资料。</p>'}</div></section><section class="rt-box">${sectionHead('WAVE SLOTS', '波次黄金插槽')}<div class="plan-wave-list">${waves.map(([wave, raw]) => { const slot = typeof raw === 'string' ? { label: raw, summary: '' } : raw; return `<article><b>波次 ${esc(wave)} · ${esc(slot.label || slot.slot_id || '未命名')}</b><p>${clean(slot.summary || '')}</p><small>${typeof raw === 'string' ? '' : (raw.rules ?? []).map(esc).join(' · ')}</small></article>`; }).join('') || '<p class="empty">暂无波次插槽。</p>'}</div></section><section class="rt-box">${sectionHead('CAPSULES', '兵书残页摘要')}<div class="capsule-list">${(s.capsules ?? []).map((capsule) => `<article class="capsule-card"><b>${esc(capsule.capsule_id)}</b><p>${clean(capsule.summary)}</p></article>`).join('') || '<p class="empty">当前没有匹配的兵书残页。</p>'}</div></section></div>`;
}

const daysOf = (s: Snap, host: string): Day[] => host !== 'all' && Array.isArray(s.scorecard_by_host?.[host]) ? s.scorecard_by_host[host]! : s.scorecard_by_host?.all ?? s.scorecard ?? [];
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
  return `<div class="score-summary-strip"><span>首过率 <b>${day?.runs ? `${num(day.first_pass)}%` : '—'}</b></span><span>3单稳态 Pass^3 <b>${pct(pass3)}</b></span><span>净拦截 <b>${pct(intercept)}</b></span><span>单票均耗 <b>${cost == null ? '—' : `$${cost.toFixed(2)}`}</b></span></div>`;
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
  return `<article class="score-row score-card-clean"><div class="sc-r1"><div class="sc-left">${mark(model.executor || model.id)}<span class="sc-name">${esc(model.id)}</span><span class="sc-role">${esc(model.role)}</span></div><div class="sc-right"><span class="sc-num">${model.runs ? num(model.score) : '—'}</span></div></div><div class="sc-human">完成 ${model.runs} 次 · 首过 ${num(model.first_pass_rate ?? 0)}% · 净拦截 ${finite(model.net_intercept_rate) ? `${num(model.net_intercept_rate)}%` : '—'} · 均耗 ${dur(model.avg_dur_s)}</div><button type="button" class="dim-toggle" data-act="sdim" data-id="${esc(model.id)}">${open ? '收起四维构成条 ▴' : '查看四维构成条 ▸'}</button><div class="acc ${open ? 'open' : ''}"><div class="acc-in"><div class="dim-grid">${bars}</div></div></div></article>`;
}
export function scoreHTML(s: Snap, rows: Row[], state: ScoreState): string {
  const days = daysOf(s, state.scoreHost), day = selectedDay(s, state), raw = day?.models ?? [];
  let models = state.scoreMode === 'executor' ? mergeModels(raw) : raw.filter((model) => !model.legacy || state.showLegacy);
  if (state.scoreMode === 'version' && raw.some((model) => !model.legacy) && !state.showLegacy) models = raw.filter((model) => !model.legacy);
  const bars = days.map((item) => `<button type="button" class="day-btn ${item.key === day?.key ? 'on' : ''}" data-act="day" data-key="${item.live ? 'live' : esc(item.key)}"><span class="day-val">${item.runs ? num(item.avg) : '—'}</span><span class="day-col"><span class="day-fill ${item.avg >= 90 ? 'tier-ok' : item.avg >= 75 ? 'tier-warn' : 'tier-err'}" style="height:${Math.max(8, clamp(item.avg))}%"></span></span><span class="day-lbl">${item.live ? '今日' : esc(item.label)}</span></button>`).join('');
  const hosts = s.scorecard_by_host ? [{ key: 'all', label: '全部' }, { key: 'local', label: '本机' }, ...Object.keys(s.scorecard_by_host).filter((key) => key !== 'all' && key !== 'local').map((key) => ({ key, label: key }))] : [];
  return `${todayWorkloadHTML(s, rows, state.lang)}${hardStandardsHTML(day)}<div class="bench-top"><span>${day?.live ? '今日实时' : esc(day?.label || '7 日趋势')} · 样本 ${num0(day?.runs)} 次</span><b class="bench-avg">${day?.runs ? num(day.avg) : '—'}</b></div><div class="day-strip">${bars}</div><div class="filter-bar"><div class="seg-tabs">${hosts.map((host) => `<button type="button" class="seg-tab ${state.scoreHost === host.key ? 'on' : ''}" data-act="shost" data-host="${esc(host.key)}">${esc(host.label)}</button>`).join('')}</div></div><div class="filter-bar"><div class="seg-tabs"><button type="button" class="seg-tab ${state.scoreMode === 'version' ? 'on' : ''}" data-act="smode" data-mode="version">按版本</button><button type="button" class="seg-tab ${state.scoreMode === 'executor' ? 'on' : ''}" data-act="smode" data-mode="executor">按执行器汇总</button></div>${raw.some((model) => model.legacy) ? `<button type="button" class="text-link" data-act="legacy">${state.showLegacy ? '收起历史版本' : '展开历史版本'}</button>` : ''}</div><div class="score-list">${models.map((model) => modelRowHTML(model, state.openDims.has(model.id))).join('') || '<p class="empty">这一天还没有模型样本。</p>'}</div>`;
}

function routePolicyHTML(s: Snap, list: string[], pin: string | null | undefined, busy: Snap['busy_executors'], tel: Snap['telemetry'], capPct: number): string {
  const ids = [...new Set([...(pin ? [pin] : []), ...list])];
  return ids.map((id, index) => {
    const pool = poolFor(id, tel ?? null, s.executors?.pools), used = pool?.used_pct ?? null, live = busy?.[id];
    return `<div class="rc-row"><div class="rc-top"><span class="rc-rank ${index === 0 ? 'first' : ''}">${index + 1}</span><div class="rc-mid">${mark(id)}<span class="rc-name">${esc(id)}</span><span class="rc-tag">${id === pin ? '黄金插槽 · 会话置顶' : '动态路由候选'}</span></div><span class="rc-state ${live?.busy ? 'busy' : 'idle'}">${live?.busy ? `忙 · ${esc(live.ticket_id)} · ${elapsedHtml(live.elapsed_s, true)}` : '空闲'}</span></div>${used == null ? '' : `<div class="quota-row"><span>${num(used)}%</span><div class="q-track"><div class="q-fill ${used >= capPct ? 'hot' : ''}" style="width:${clamp(used)}%"></div></div><span>${esc(resetTxt(pool?.hours_to_reset))}</span></div>`}</div>`;
  }).join('') || '<p class="empty">尚未配置执行器。</p>';
}
export function policyHTML(s: Snap, rawCfgOpen: boolean, t: Translate): string {
  const capPct = num0(s.routing?.soft_cap_pct, 80), coding = s.executors?.coding ?? [], review = s.executors?.review ?? [];
  const slots = (s.slots ?? []).map((slot) => `<span class="ov-chip">${esc(slot.label)} · ${num0(slot.max_parallel, 1)} 并行</span>`).join('');
  const capsules = (s.capsules ?? []).map((capsule) => `<article class="capsule-card"><b>${esc(capsule.capsule_id)}</b><p>${clean(capsule.summary)}</p></article>`).join('');
  return `<section class="rt-box policy-tiers">${sectionHead('3-TIER ROUTING', '3 梯队路由', '<span>主力注水 → 溢位补位 → 压轴救场</span>')}<div class="route-list">${routePolicyHTML(s, coding, s.policy?.coding_pin, s.busy_executors, s.telemetry, capPct)}</div></section><section class="rt-box">${sectionHead('GOLDEN SLOTS', '黄金插槽清单')}<div class="ov-routes">${slots || '暂无插槽'}</div></section><section class="rt-box">${sectionHead('CAPSULES', '兵书残页摘要')}<div class="capsule-list">${capsules || '<p class="empty">暂无残页</p>'}</div></section><article class="paper-card"><div class="pol-hd"><h3>${esc(t('whoReviews'))}</h3><span class="pol-hint">严禁同族自审</span></div><div class="route-list">${routePolicyHTML(s, review, s.policy?.review_pin, s.busy_executors, s.telemetry, capPct)}</div></article><article class="paper-card"><div class="pol-hd"><h3>${esc(t('policyTitle'))}</h3></div><div class="spec-list"><div class="spec-row"><span class="spec-k">代码仓</span><span class="spec-v">${esc(TRACK[s.tracker_kind ?? 'auto'])}</span></div><div class="spec-row"><span class="spec-k">复核策略</span><span class="spec-v">${esc(MODE[s.workflow?.review_mode ?? 'single'])}</span></div><div class="spec-row"><span class="spec-k">自动合入</span><span class="spec-v">${s.auto_merge ? '全绿自动合入' : '等待人工确认'}</span></div><div class="spec-row"><span class="spec-k">自动清理</span><span class="spec-v">${s.gc_auto_delete ? '安全回收工作树' : '手动确认清理'}</span></div></div><button type="button" class="dim-toggle" data-act="rawcfg">${rawCfgOpen ? '收起原始配置 ▴' : '查看原始配置 ▸'}</button><div class="acc ${rawCfgOpen ? 'open' : ''}"><div class="acc-in"><pre class="raw-cfg">${esc(JSON.stringify({ workflow: s.workflow, routing: s.routing, policy: s.policy }, null, 2))}</pre></div></div></article>`;
}
