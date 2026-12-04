import { campaignPlanOf, clean, esc, hostTxt, num0, type Row, type Snap } from './views.ts';

export type WizardState = {
  open: boolean; planOpen: boolean; step: 1 | 2 | 3;
  slotId: string; capsuleIds: string[]; pool: string; notice: string;
  planScale?: number; campaignId?: string | null;
};

export function createWizardState(): WizardState {
  return { open: false, planOpen: false, step: 1, slotId: '', capsuleIds: [], pool: '', notice: '', planScale: 100, campaignId: null };
}

export function poolOptions(s: Snap, rows: Row[]): Array<{ id: string; label: string; detail: string }> {
  const remote = new Set<string>();
  for (const row of rows) if (row.host && row.host !== 'local') remote.add(row.host);
  for (const live of Object.values(s.busy_executors ?? {})) if (live.host && live.host !== 'local') remote.add(live.host);
  const current = s.host_health?.host;
  if (current && current !== 'local') remote.add(current);
  return [
    { id: 'local', label: '本机算力池', detail: '低延迟 · 天青蓝通道' },
    ...[...remote].map((id) => ({ id, label: `${hostTxt(id)} · SSH 算力池`, detail: '远端 · 琥珀橙通道' })),
    ...(remote.size ? [] : [{ id: 'ssh-auto', label: '远端 SSH 自动选池', detail: '按健康准入与额度水位分配' }]),
  ];
}

export function planDocumentText(s: Snap, rows: Row[] = [], campaignId: string | null = null): string {
  const plan = campaignPlanOf(s, campaignId) ?? s.plan;
  if (!plan) return '尚未登记计划书。可先在主会话明确目标、路线、波次与验收标准。';
  const lines = [`# ${plan.goal || '当前计划'}`, ''];
  if (plan.campaign_id || campaignId) lines.push(`计划编号：${plan.campaign_id || campaignId}`);
  if (plan.doc) lines.push(`计划文件：${plan.doc}`);
  if (plan.milestone) lines.push(`里程碑：${plan.milestone}`);
  if (plan.tracker_binding?.mode) lines.push(`同步模式：${plan.tracker_binding.mode}${plan.tracker_binding.project ? ` (${plan.tracker_binding.project})` : ''}`);
  if (plan.streams?.length) {
    lines.push('', '## 业务路线（Stream）');
    for (const stream of plan.streams) {
      const own = rows.filter((r) => r.streamId === stream.id);
      const done = own.filter((r) => r.state === 'merged').length;
      lines.push(`- ${stream.label || stream.id}（${stream.id}${own.length ? ` · ${done}/${own.length}` : ''}）${stream.summary ? `：${stream.summary}` : ''}`);
    }
  }
  const slots = Object.entries(plan.wave_slots ?? {});
  if (slots.length) {
    lines.push('', '## 波次安排（Wave）');
    for (const [wave, raw] of slots) {
      const slot = typeof raw === 'string' ? { label: raw } : raw;
      const wRows = rows.filter((r) => r.wave === Number(wave));
      lines.push(`- 波次 ${wave}：${slot.label || slot.slot_id || '未命名'}`);
      if (typeof raw !== 'string' && raw.summary) lines.push(`  摘要：${raw.summary}`);
      if (wRows.length) lines.push(`  工单：${wRows.map((r) => `${r.id} [${r.state}]`).join(' · ')}`);
      if (typeof raw !== 'string') for (const rule of raw.rules ?? []) lines.push(`  - ${rule}`);
    }
  }
  if (plan.tips) lines.push('', '## 经验规则摘要', plan.tips);
  return lines.join('\n');
}

export function launchCommand(s: Snap, state: WizardState): string {
  const slot = (s.slots ?? []).find((item) => item.id === state.slotId);
  if (!slot) return '';
  const selected = (s.capsules ?? []).filter((item) => state.capsuleIds.includes(item.capsule_id));
  const pool = state.pool === 'local' ? '本机' : state.pool === 'ssh-auto' ? '远端 SSH 自动选池' : `远端 ${hostTxt(state.pool)}`;
  return [
    `请在主会话按编排模板「${slot.label}」（${slot.id}）立项。`,
    `业务目标：${s.plan?.goal || '请先与我确认本次业务目标与交付边界'}`,
    `经验规则：${selected.length ? `${selected.length} 条 · ${selected.map((item) => item.capsule_id).join('、')}` : '不附加，遵循仓库现行规范'}`,
    `算力池：${pool || '待选择'}`,
    `编排约束：复核 ${slot.review_mode || '按仓库默认'}；最大并行 ${num0(slot.max_parallel, 1)}；SSH 溢出 ${slot.overflow_to_ssh ? '允许' : '关闭'}。`,
    '请先确认工单 allowed_files 物理不相交、依赖波次与 verify_commands，再开始编排；本口令不会由看板自动执行。',
  ].join('\n');
}

export function reduceWizard(state: WizardState, act: string, value: string, s: Snap, rows: Row[]): WizardState {
  const next = { ...state, capsuleIds: [...state.capsuleIds], notice: '' };
  if (act === 'wizard-open') return { ...createWizardState(), open: true, slotId: s.slots?.[0]?.id ?? '', pool: poolOptions(s, rows)[0]?.id ?? 'local', campaignId: state.campaignId ?? null };
  if (act === 'wizard-close') return { ...next, open: false, planOpen: false };
  if (act === 'plan-preview') return { ...next, planOpen: !state.planOpen };
  if (act === 'plan-close') return { ...next, planOpen: false };
  if (act === 'plan-zoom') {
    const cur = state.planScale ?? 100;
    const delta = Number(value);
    const planScale = value === 'reset' ? 100 : Math.max(75, Math.min(160, cur + (Number.isFinite(delta) ? delta : 0)));
    return { ...next, planScale };
  }
  if (act === 'wizard-slot') return { ...next, slotId: value, step: 2 };
  if (act === 'wizard-capsule') {
    next.capsuleIds = next.capsuleIds.includes(value) ? next.capsuleIds.filter((id) => id !== value) : [...next.capsuleIds, value];
    return next;
  }
  if (act === 'wizard-pool') return { ...next, pool: value };
  if (act === 'wizard-next') return { ...next, step: Math.min(3, state.step + 1) as 1 | 2 | 3 };
  if (act === 'wizard-back') return { ...next, step: Math.max(1, state.step - 1) as 1 | 2 | 3 };
  if (act === 'wizard-step') {
    const step = Number(value);
    return { ...next, step: step === 2 || step === 3 ? step : 1 };
  }
  return next;
}

function previewHTML(s: Snap, rows: Row[] = [], scale = 100, campaignId: string | null = null): string {
  const px = (12 * scale / 100).toFixed(1);
  const plan = campaignPlanOf(s, campaignId) ?? s.plan;
  return `<div class="modal-veil"><section class="plan-modal" role="dialog" aria-modal="true" aria-label="计划书只读预览"><header><div><small>计划书 · 只读预览${campaignId ? ` · ${esc(campaignId)}` : ''}</small><h2>${esc(plan?.goal || '计划书')}</h2></div><div class="doc-zoom"><button type="button" data-act="plan-zoom" data-id="-15" aria-label="缩小字号">A-</button><button type="button" data-act="plan-zoom" data-id="reset" title="重置字号">${scale}%</button><button type="button" data-act="plan-zoom" data-id="15" aria-label="放大字号">A+</button><button type="button" data-act="plan-close">关闭</button></div></header><pre style="font-size:${px}px">${esc(planDocumentText(s, rows, campaignId))}</pre><footer>仅展示快照中的计划资料，不写入仓库。</footer></section></div>`;
}

export function wizardHTML(s: Snap, state: WizardState, rows: Row[] = []): string {
  if (state.planOpen) return previewHTML(s, rows, state.planScale ?? 100, state.campaignId ?? null);
  if (!state.open) return '';
  const slots = s.slots ?? [], capsules = s.capsules ?? [], pools = poolOptions(s, rows);
  const steps = ['① 选编排模板', '② 经验规则摘要', '③ 选本机或远端算力池'];
  const stepper = steps.map((label, i) => `<button type="button" class="wizard-step ${state.step === i + 1 ? 'on' : ''}" data-act="wizard-step" data-id="${i + 1}" aria-pressed="${state.step === i + 1}">${label}</button>`).join('');
  let body = '';
  if (state.step === 1) {
    body = `<div class="wizard-card-grid">${slots.map((slot) => `<button type="button" class="wizard-choice tally-card ${state.slotId === slot.id ? 'on' : ''}" data-act="wizard-slot" data-id="${esc(slot.id)}"><span class="choice-kicker" title="编排模板">编排模板 · ${esc(slot.review_mode || 'standard')}</span><strong>${esc(slot.label)}</strong><span>${clean(slot.summary)}</span><small>并行 ${num0(slot.max_parallel, 1)} · ${slot.overflow_to_ssh ? '可溢出 SSH' : '仅本机'}</small></button>`).join('') || '<p class="empty">当前快照尚无编排模板。</p>'}</div>`;
  } else if (state.step === 2) {
    const active = capsules.filter((capsule) => capsule.status !== 'draft').length;
    body = `<p class="wizard-hint">经验规则只在策略页展开标题与状态。向导只给出计数，不会改写仓库策略。</p><p class="empty">经验规则 ${active || capsules.length} 条 · 草稿 ${(capsules.length - active) || 0} 条</p>`;
  } else {
    const command = launchCommand(s, state);
    body = `<div class="pool-grid">${pools.map((pool) => `<button type="button" class="wizard-choice ${pool.id === 'local' ? 'local' : 'remote'} ${state.pool === pool.id ? 'on' : ''}" data-act="wizard-pool" data-id="${esc(pool.id)}" aria-pressed="${state.pool === pool.id}"><strong>${esc(pool.label)}</strong><span>${esc(pool.detail)}</span></button>`).join('')}</div><pre class="command-preview">${esc(command || '请先回到第①步，选择当前快照中仍存在的编排模板。')}</pre><button type="button" class="copy-command" data-act="wizard-copy"${command ? '' : ' disabled'}>一键复制立项口令</button>`;
  }
  return `<div class="modal-veil wizard-veil"><section class="launch-wizard" role="dialog" aria-modal="true" aria-label="30 秒三步发车"><header><div><small>READ-ONLY LAUNCH GUIDE</small><h2>30 秒三步发车</h2></div><button type="button" data-act="wizard-close">关闭</button></header><nav class="wizard-steps">${stepper}</nav><div class="wizard-body">${body}</div><footer><span>${esc(state.notice || '纯只读生成 · 仅复制到剪贴板')}</span><span class="wizard-nav"><button type="button" data-act="plan-preview">计划书只读预览</button>${state.step > 1 ? '<button type="button" data-act="wizard-back">上一步</button>' : ''}${state.step < 3 ? '<button type="button" data-act="wizard-next">下一步</button>' : ''}</span></footer></section></div>`;
}

export async function copyLaunchCommand(text: string): Promise<string> {
  if (!text) return '请先选择当前快照中的编排模板';
  if (!navigator.clipboard?.writeText) return '当前宿主未开放剪贴板，请手动选中口令复制';
  try { await navigator.clipboard.writeText(text); return '立项口令已复制 · 看板未执行任何写操作'; }
  catch { return '复制失败，请手动选中口令复制'; }
}
