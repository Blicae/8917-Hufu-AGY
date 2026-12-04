/// <reference lib="dom" />
import type { AutopilotTraceItem, MergeGateView, MrDetail, RunbookStatsView } from '../types.ts';
import {
  HOLD, HOT, activeCampaignId, campaignsOf, canvasRows, clean, durMs, elapsedHtml, esc, execPill, fmtAgo, gateBannerHTML, hostTxt,
  isArchivedRow, isReleaseUrl, mrPreviewHTML, releaseUrlOf, rowsOf, safeHttpUrl, stLabel, tokenPair, uiTerms, num0, type Lang, type Row, type Snap, type Ticket,
} from './views.ts';
import type { createPanorama } from './panorama.ts';
import { copyLaunchCommand, launchCommand, reduceWizard, type WizardState } from './wizard.ts';

export type DetailDispatch = { role: string; executor: string; model_version?: string | null; thinking?: string | null; state: string; error_code?: string | null; created_at: string; finished_at?: string | null; duration_ms?: number | null; input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null; live_activity?: string | null };
export type DetailBody = { ticket?: Ticket; merge_gate?: MergeGateView | null; dispatches?: DetailDispatch[]; events?: Array<{ event_type: string; summary: string; created_at: string }>; mr_detail?: MrDetail | null };
export type ToolBody = { isError?: boolean; structuredContent?: unknown; content?: Array<{ type: string; text?: string }> };
export type PanelSnap = Snap & { mcp_drift?: { stale: boolean; running_version: string; disk_version: string | null; mtime_changed: boolean } };
export function clockSec(ts?: string | null): string {
  const ms = ts ? Date.parse(ts) : Date.now();
  if (!Number.isFinite(ms)) return '--:--:--';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}
const isPlain = (x: unknown): boolean => Boolean(x && typeof x === 'object' && !Array.isArray(x));
export const asSnap = (v: unknown): PanelSnap | null => {
  if (!isPlain(v)) return null;
  const s = v as Record<string, unknown>;
  const arrOk = (k: string) => s[k] === undefined || (Array.isArray(s[k]) && (s[k] as unknown[]).every(isPlain));
  const objOk = (k: string) => s[k] === undefined || s[k] === null || isPlain(s[k]);
  if (!['streams', 'cards', 'ready', 'flying', 'gc_queue', 'done', 'bulletin', 'scorecard', 'capabilities', 'waves', 'tracks', 'workspaces'].every(arrOk)) return null;
  if (!['plan', 'autopilot', 'release', 'policy', 'workflow', 'config_meta', 'routing', 'executors', 'telemetry', 'guard', 'busy_executors', 'host_health'].every(objOk)) return null;
  return s.unbound === true || Array.isArray(s.cards) || Array.isArray(s.flying) || Array.isArray(s.bulletin) || Array.isArray(s.scorecard) || Array.isArray(s.tracks) ? (s as PanelSnap) : null;
};
export function unpack(res: ToolBody): PanelSnap | null {
  const direct = asSnap(res.structuredContent);
  if (direct) return direct;
  for (const b of res.content ?? []) {
    if (b.type === 'text' && b.text) { try { const s = asSnap(JSON.parse(b.text)); if (s) return s; } catch { /* next */ } }
  }
  return null;
}
export function workspaceButtons(list: NonNullable<Snap['workspaces']>): string {
  return list.map((w) => {
    const badges = [
      w.attention ? `<span class="ws-b warn">待裁 ${num0(w.attention)}</span>` : '',
      w.ready ? `<span class="ws-b ready">待合 ${num0(w.ready)}</span>` : '',
      w.active ? `<span class="ws-b accent">在飞 ${num0(w.active)}</span>` : '',
    ].join('');
    const label = [w.name, w.target_branch].filter(Boolean).join(' · ');
    return `<button type="button" class="ws-item ${w.current ? 'on' : ''}" data-act="ws-pick" data-ws="${esc(w.id)}"><span>${w.current ? '✓ ' : ''}${esc(label)}</span>${badges}</button>`;
  }).join('');
}
type TaskDetailContext = { detailCache: Map<string, { data?: DetailBody | null; loading?: boolean; err?: string }>; canLink: boolean; lang: Lang; openMrFiles: Set<string>; openGates: Set<string>; gate: MergeGateView | null; dotTone: string };
export function taskDetailHTML(r: Row, ctx: TaskDetailContext): string {
  const cache = ctx.detailCache.get(r.id), det = cache?.data, disps = det?.dispatches ?? [], latest = disps[0];
  const liveAct = r.liveActivity || det?.ticket?.live_activity || latest?.live_activity;
  const actionLine = liveAct ? `当前动作：${clean(liveAct)}` : r.events ? `最近状态：${clean(r.events)}` : esc(stLabel(r.state, ctx.lang));
  const { gate, dotTone } = ctx;
  const url = safeHttpUrl(det?.mr_detail?.web_url ?? det?.ticket?.mr_url ?? r.mr);
  const extBtn = ctx.canLink && url ? `<button type="button" class="text-link" data-act="link" data-url="${esc(url)}">${url.includes('/pull/') ? 'GitHub ↗' : '外部打开 ↗'}</button>` : '';
  const dispNote = disps.length ? disps.slice(0, 2).map((d) => {
    const t = tokenPair(d.input_tokens, d.output_tokens);
    return `${d.role === 'review' ? '复核' : '编码'} ${execPill(d.executor, d.model_version, d.thinking)} · ${d.duration_ms != null ? durMs(d.duration_ms) : d.state}${t ? ` · ${t}` : ''}`;
  }).join('；') : '';
  const ageTag = r.updatedAt ? fmtAgo(Math.max(0, Math.floor((Date.now() - Date.parse(r.updatedAt)) / 1000))) : '';
  const diagHint = r.state === 'failed' || r.state === 'ready_to_merge' || HOLD.has(r.state)
    ? `<div style="font-size:11.5px;color:var(--warn)">诊断建议：目标分支 ${esc(r.target || 'main')} 如有整合合入/变基，可在主对话执行 <code>hufu_reconcile</code> 对账</div>`
    : '';
  return `<div class="task-detail"><div>${actionLine}${cache?.loading && !det ? '（拉取详情…）' : ''}</div>${diagHint}<div class="tech-line"><span>票号 <b>${esc(r.id)}</b></span><span>宿主机 <b>${esc(hostTxt(r.host))}</b></span><span>执行器 <b>${esc(execPill(r.executor, r.mv, r.th))}</b></span><span>耗时 <b>${elapsedHtml(r.elapsed, HOT.has(r.state))}</b></span>${ageTag && ageTag !== '—' ? `<span>更新 <b>${esc(ageTag)}</b></span>` : ''}${r.iid != null ? `<span>关联 <b>#${esc(r.iid)}</b></span>` : ''}</div>${dispNote ? `<div style="font-size:12px;color:var(--muted)">轮次账本：${esc(dispNote)}</div>` : ''}${det?.mr_detail ? mrPreviewHTML(r, det.mr_detail, ctx.openMrFiles.has(r.id)) : ''}${gate ? gateBannerHTML(r, gate, ctx.openGates.has(r.id), dotTone) : ''}<div class="detail-foot"><span style="font-size:11.5px;color:var(--subtle)">分支 ${esc(r.branch || '—')}</span><span style="display:inline-flex;gap:10px">${extBtn}<button type="button" class="text-link" data-act="jump-ticket" data-id="${esc(r.id)}">查看流水 ↗</button></span></div></div>`;
}
function captureFocus(root: HTMLElement): (() => void) | null {
  const ae = document.activeElement;
  if (!(ae instanceof HTMLElement) || !root.contains(ae)) return null;
  if (ae.id) { const id = ae.id; return () => { const n = document.getElementById(id); if (n instanceof HTMLElement && root.contains(n)) n.focus({ preventScroll: true }); }; }
  const attrs = (['data-act', 'data-id', 'data-wave', 'data-key', 'data-ticket', 'data-tab', 'data-mode', 'data-stream', 'data-ws'] as const)
    .map((k) => [k, ae.getAttribute(k)] as const).filter((pair): pair is readonly [typeof pair[0], string] => pair[1] !== null);
  if (!attrs.length) return null;
  const sel = ae.tagName.toLowerCase() + attrs.map(([k, v]) => `[${k}="${CSS.escape(v)}"]`).join('');
  return () => { root.querySelector<HTMLElement>(sel)?.focus({ preventScroll: true }); };
}
export function replaceScrollContent(root: HTMLElement, html: string): void {
  const selectors = ['.pan-viewport', '.ov-controls > .ov-routes'];
  const positions = selectors.map((selector) => {
    const el = root.querySelector<HTMLElement>(selector);
    return { selector, left: el?.scrollLeft ?? 0, top: el?.scrollTop ?? 0 };
  });
  const restoreFocus = captureFocus(root);
  root.innerHTML = html;
  for (const { selector, left, top } of positions) root.querySelector<HTMLElement>(selector)?.scrollTo(left, top);
  restoreFocus?.();
}
export type PanelActionContext = {
  last: PanelSnap; wizard: WizardState; lang: Lang; themePref: 'auto' | 'light' | 'dark'; guardPinned: boolean | null;
  surfacePreference: 'auto' | 'wide' | 'narrow'; drawerOpen: boolean; docScale: number; docSeq: number;
  docPreview: { title: string; text: string; err?: string } | null; selectedWorkspace: string | null; wsPopOpen: boolean;
  selectedStream: string | null; panoramaTicket: string | null; progressTicket: string | null; showHistory: boolean;
  workloadOpen: boolean; parkedOpen: boolean; showDrafts: boolean; debtOpen: boolean; briefOpen: boolean; showRel: boolean;
  rawCfgOpen: boolean; showLegacy: boolean; showDone: boolean; boardLimit: number; boardTicket: string | null; tab: number;
  selectedCampaign: string | null; updateOpen: boolean; isGlobalSurface: boolean;
  boardView: 'stream' | 'digest'; boardFilter: 'all' | 'active' | 'warn' | 'done'; scoreKey: string | null;
  scoreMode: 'version' | 'executor'; scoreHost: string; canLink: boolean;
  closedPlanWaves: Set<string>; openGates: Set<string>; openMrFiles: Set<string>; openTasks: Set<string>;
  openMs: Set<string>; openStream: Set<number>; openDims: Set<string>; detailCache: Map<string, { data?: DetailBody | null; loading?: boolean; err?: string }>;
  viewEl: HTMLElement; panCtrl: ReturnType<typeof createPanorama>;
  render(): void; applyTheme(): void; applyLang(): void; guardIsOpen(): boolean; syncChrome(rows: Row[]): void;
  openDoc(doc: string, owner?: string): Promise<void>; poll(force?: boolean): Promise<void>;
  openMr(url: string): Promise<void>; loadDetail(id: string): Promise<void>; wideSurface(): boolean;
  activeWorkspace(): string; callUiTool(name: string, args: Record<string, unknown>): Promise<ToolBody>;
};
/** 工作区切换分权：仅全局总看板或尚未认领的冷启动 unbound 态允许切仓/认领；认领发出即同步锁定。 */
export const canSwitchWorkspace = (isGlobalSurface: boolean, snap: PanelSnap, selectedWorkspace: string | null = null): boolean =>
  isGlobalSurface || (Boolean(snap.unbound) && !selectedWorkspace);
const AP_STATUS: Record<string, string> = {
  running: '运行中', verifying: '终验中', completed: '已通关', partial_parked: '部分泊车',
  verify_failed: '终验未过', stale: '已失联', timeout: '已超时', stalled: '已停滞',
};
type TraceSnap = PanelSnap & { autopilot_trace?: AutopilotTraceItem[]; runbook_stats?: RunbookStatsView };
/** 痕迹优先读顶层 / autopilot.trace，否则读随 runbook_stats 下发的本轮里程碑。 */
export function autopilotTracesOf(snap: PanelSnap): AutopilotTraceItem[] {
  const extra = snap as TraceSnap;
  return extra.autopilot_trace ?? extra.autopilot?.trace ?? extra.runbook_stats?.autopilot_trace ?? [];
}
function traceListHTML(trace: AutopilotTraceItem[]): string {
  return trace.map((item) => `<li><code>${esc(item.ticket_id)}</code><b>${esc(item.label)}</b><span>${esc(item.summary)}</span><time>${esc(item.created_at)}</time></li>`).join('');
}
/** 总览只读战报：无在飞推进时仍展示最近一轮摘要与痕迹。 */
export function autopilotBriefHTML(snap: PanelSnap): string {
  const ap = snap.autopilot;
  const trace = autopilotTracesOf(snap);
  if (!ap || (!ap.summary && !trace.length)) return '';
  const rows = traceListHTML(trace);
  return `<section class="ap-brief">${ap.summary ? `<p class="ap-sum">${esc(ap.summary)}</p>` : ''}${rows ? `<ol class="ap-trace">${rows}</ol>` : ''}</section>`;
}
/** 顶栏「自动推进」只读悬浮层文案。零写按钮、零输入。open 为 false 时不渲染明细。 */
export function autopilotChrome(snap: PanelSnap, open: boolean, online: boolean): { show: boolean; title: string; pill: string; pop: string } {
  const ap = snap.autopilot;
  const trace = autopilotTracesOf(snap);
  const memorable = Boolean(ap && (ap.summary || trace.length || ap.status === 'completed' || ap.status === 'partial_parked' || ap.status === 'verify_failed' || ap.status === 'stale' || ap.status === 'timeout' || ap.status === 'stalled'));
  if (!online || !ap || (!ap.active && !memorable)) return { show: false, title: '', pill: '', pop: '' };
  const term = uiTerms(snap).autopilot, status = AP_STATUS[ap.status] ?? ap.status;
  const total = ap.ticket_ids?.length ?? 0, queued = ap.chain_waiting ?? 0, parked = ap.parked_count ?? 0;
  const title = `PID ${ap.pid} · 已合 ${ap.merged_count}/${total}${queued ? ` · 串审排队 ${queued}` : ''}${parked ? ` · 泊车 ${parked}` : ''}`;
  const dot = ap.active ? 'accent' : ap.status === 'completed' ? 'ok' : 'warn';
  const rows = traceListHTML(trace);
  const pop = `<div class="ap-pop-hd"><b>${esc(term)} · ${esc(status)}</b><span>PID ${esc(String(ap.pid))}</span></div><div class="ap-pop-meta">已合 ${esc(String(ap.merged_count))}/${esc(String(total))} · 串审排队 ${esc(String(queued))} · 泊车 ${esc(String(parked))}</div>${ap.summary ? `<p class="ap-sum">${esc(ap.summary)}</p>` : ''}${rows ? `<ol class="ap-trace">${rows}</ol>` : '<p class="empty">本轮还没有自动推进痕迹</p>'}`;
  return { show: true, title, pill: `<span class="dot ${dot}"></span><span>${esc(term)} · ${esc(status)}</span>`, pop: open ? pop : '' };
}
/** 顶栏只读更新胶囊：零自动安装、零写按钮；Release 只走 data-act="link" 外链通道（绝不用锚点标签直链），且仅认官方 tag 前缀。 */
export function updateCapsuleHTML(s: PanelSnap, open: boolean, show: boolean): string {
  const info = s.update_info ?? null, latest = typeof info?.latest_version === 'string' ? info.latest_version : null;
  const url = releaseUrlOf(latest);
  if (!show || !url || !(info?.update_available ?? info?.available)) return '';
  const guide = open
    ? `<span class="upd-guide">远端 v${esc(latest)} · 本地 v${esc(info?.current_version ?? '')} · 手动升级：<code>git pull &amp;&amp; npm ci &amp;&amp; npm run install:plugin</code> 后在 Customizations 重载 hufu-agy（看板不会自动安装或覆盖任何文件）<button type="button" class="text-link" data-act="link" data-url="${esc(url)}">Release ↗</button></span>`
    : '';
  return `<button type="button" class="upd-capsule" data-act="upd-toggle" aria-expanded="${open}">⬆ v${esc(latest)} 可升级</button>${guide}`;
}
/** 计划书单源原文：登记 doc_path 或旧快照 plan.doc 均走 hufu_ui_doc_preview；未登记或 missing_doc 回退内存合成；所有分支先递增 token 防迟到响应覆盖。 */
async function openPlanDoc(ctx: PanelActionContext, cid: string | null): Promise<void> {
  const target = cid || ctx.selectedCampaign || activeCampaignId(ctx.last, null);
  const camp = campaignsOf(ctx.last).find((c) => c.id === target) ?? null;
  const legacyDoc = !camp && typeof ctx.last.plan?.doc === 'string' && ctx.last.plan.doc.trim() ? ctx.last.plan.doc.trim() : '';
  const seq = ++ctx.docSeq;
  const fallback = (): void => { ctx.docPreview = null; ctx.wizard = { ...ctx.wizard, planOpen: true, campaignId: target }; ctx.render(); };
  if (!camp?.doc_path && !legacyDoc) { fallback(); return; }
  const ws = ctx.activeWorkspace(), title = target ? `计划书原文 · ${target}` : '计划书原文';
  ctx.docPreview = { title, text: '读取中…' }; ctx.render();
  try {
    const res = await ctx.callUiTool('hufu_ui_doc_preview', { doc: 'plan', ...(target ? { campaign_id: target } : {}), ...(ws ? { workspace: ws } : {}) });
    if (seq !== ctx.docSeq || ws !== ctx.activeWorkspace()) return;
    const sc = res.isError ? null : (res.structuredContent as { text?: string; truncated?: boolean } | null);
    if (typeof sc?.text !== 'string') { fallback(); return; }
    ctx.docPreview = { title, text: sc.truncated ? `${sc.text}\n（已截断至 16KB）` : sc.text };
  } catch { if (seq === ctx.docSeq) fallback(); return; }
  ctx.render();
}
export function dispatchPanelAction(act: string, btn: HTMLElement, ctx: PanelActionContext): void {
  if (act === 'surface-toggle') { ctx.surfacePreference = ctx.wideSurface() ? 'narrow' : 'wide'; ctx.drawerOpen = true; ctx.render(); return; }
  if (act === 'drawer-toggle') { ctx.drawerOpen = !ctx.drawerOpen; ctx.render(); return; }
  if (act === 'wizard-copy') {
    const command = launchCommand(ctx.last, ctx.wizard);
    if (!command) { ctx.wizard.notice = '请先选择当前快照中的编排模板'; ctx.render(); return; }
    ctx.wizard.notice = '正在复制…'; ctx.render();
    void copyLaunchCommand(command).then((notice) => { ctx.wizard.notice = notice; ctx.render(); });
    return;
  }
  if (act.startsWith('wizard-') || act === 'plan-preview' || act === 'plan-close' || act === 'plan-zoom') {
    ctx.wizard = reduceWizard(ctx.wizard, act, btn.dataset.id ?? '', ctx.last, rowsOf(ctx.last)); ctx.render(); return;
  }
  if (act === 'plan-wave-toggle') {
    const w = btn.dataset.wave ?? '';
    if (w) { if (ctx.closedPlanWaves.has(w)) ctx.closedPlanWaves.delete(w); else ctx.closedPlanWaves.add(w); ctx.render(); }
    return;
  }
  if (act === 'plan-waves-all') {
    ctx.closedPlanWaves.clear();
    if (btn.dataset.id === 'collapse') for (const w of Object.keys(ctx.last.plan?.wave_slots ?? {})) ctx.closedPlanWaves.add(w);
    ctx.render(); return;
  }
  if (act === 'doc-zoom') {
    const d = Number(btn.dataset.id);
    ctx.docScale = btn.dataset.id === 'reset' ? 100 : Math.max(75, Math.min(160, ctx.docScale + (Number.isFinite(d) ? d : 0)));
    ctx.render(); return;
  }
  if (act === 'theme') {
    ctx.themePref = ctx.themePref === 'auto' ? 'light' : ctx.themePref === 'light' ? 'dark' : 'auto';
    try { window.localStorage.setItem('hufu.theme', ctx.themePref); } catch {}
    ctx.applyTheme(); return;
  }
  if (act === 'lang') {
    ctx.lang = ctx.lang === 'zh' ? 'en' : 'zh';
    try { window.localStorage.setItem('hufu.lang', ctx.lang); } catch {}
    ctx.applyLang(); ctx.render(); return;
  }
  if (act === 'guard-toggle') { ctx.guardPinned = !ctx.guardIsOpen(); ctx.render(); return; }
  if (act === 'doc') { void ctx.openDoc(btn.dataset.doc ?? '', btn.dataset.owner); return; }
  if (act === 'doc-close') { ctx.docPreview = null; ctx.docSeq += 1; ctx.render(); return; }
  if (act === 'refresh' || act === 'reconnect') { void ctx.poll(true); return; }
  if (act === 'ws-pick') {
    const id = btn.dataset.ws ?? '';
    ctx.wsPopOpen = false;
    if (!canSwitchWorkspace(ctx.isGlobalSurface, ctx.last, ctx.selectedWorkspace)) { ctx.syncChrome(rowsOf(ctx.last)); return; }
    if (id) {
      if (id !== ctx.selectedWorkspace) { ctx.docPreview = null; ctx.docSeq += 1; }
      ctx.selectedWorkspace = id; ctx.syncChrome(rowsOf(ctx.last)); void ctx.poll(true);
    } else ctx.syncChrome(rowsOf(ctx.last));
    return;
  }
  if (act === 'link') {
    const url = btn.dataset.url;
    if (!ctx.canLink || !url) return;
    if (btn.closest('.upd-pill') && !isReleaseUrl(url)) return;
    void ctx.openMr(url); return;
  }
  if (act === 'upd-toggle') { ctx.updateOpen = !ctx.updateOpen; ctx.render(); return; }
  if (act === 'plan-doc') { void openPlanDoc(ctx, btn.dataset.cid || null); return; }
  if (act === 'camp-pick' || act === 'camp-all') {
    const cid = act === 'camp-all' ? null : (btn.dataset.cid || null);
    if (cid !== ctx.selectedCampaign) { ctx.docPreview = null; ctx.docSeq += 1; }
    ctx.selectedCampaign = cid;
    ctx.wizard = { ...ctx.wizard, campaignId: cid };
    ctx.render();
    ctx.panCtrl.focusCampaign(cid);
    return;
  }
  if (act === 'ov-stream') { ctx.selectedStream = btn.dataset.stream ?? null; ctx.panoramaTicket = null; ctx.panCtrl.reset(); ctx.render(); return; }
  if (act === 'pan-history') { ctx.showHistory = !ctx.showHistory; if (!ctx.showHistory) ctx.progressTicket = null; ctx.panCtrl.reset(); ctx.render(); return; }
  if (act === 'pan-fit') { ctx.panCtrl.fit(true); return; }
  if (act === 'pan-zoom-in') { ctx.panCtrl.zoom(1.18); return; }
  if (act === 'pan-zoom-out') { ctx.panCtrl.zoom(1 / 1.18); return; }
  if (act === 'pan-zoom-100') { ctx.panCtrl.reset100(); return; }
  if (act === 'workload') { ctx.workloadOpen = !ctx.workloadOpen; ctx.render(); return; }
  if (act === 'parked') { ctx.parkedOpen = !ctx.parkedOpen; ctx.render(); return; }
  if (act === 'draft-caps') { ctx.showDrafts = !ctx.showDrafts; ctx.render(); return; }
  if (act === 'pan-close' && ctx.panoramaTicket) { ctx.panoramaTicket = null; ctx.render(); return; }
  if (act === 'debt') { ctx.debtOpen = !ctx.debtOpen; ctx.render(); return; }
  if (act === 'brief') { ctx.briefOpen = !ctx.briefOpen; ctx.render(); return; }
  if (act === 'rel') { ctx.showRel = !ctx.showRel; ctx.render(); return; }
  if (act === 'rawcfg') { ctx.rawCfgOpen = !ctx.rawCfgOpen; ctx.render(); return; }
  if (act === 'legacy') { ctx.showLegacy = !ctx.showLegacy; ctx.render(); return; }
  if (act === 'toggle-done') { ctx.showDone = !ctx.showDone; ctx.render(); return; }
  if (act === 'gate-raw') { const id = btn.dataset.id ?? ''; if (id) { if (ctx.openGates.has(id)) ctx.openGates.delete(id); else ctx.openGates.add(id); ctx.render(); } return; }
  if (act === 'mr-files') { const id = btn.dataset.id ?? ''; if (id) { if (ctx.openMrFiles.has(id)) ctx.openMrFiles.delete(id); else ctx.openMrFiles.add(id); ctx.render(); } return; }
  if (act === 'bmore') { ctx.boardLimit += 40; ctx.render(); return; }
  if (act === 'focus-task') {
    const id = btn.dataset.id ?? '';
    if (!id) return;
    const targetRow = rowsOf(ctx.last).find((r) => r.id === id);
    if (targetRow) {
      if (isArchivedRow(targetRow)) ctx.showDone = true;
      if (ctx.selectedStream !== null) ctx.selectedStream = targetRow.streamId;
    }
    ctx.openTasks.add(id); void ctx.loadDetail(id);
    const escSel = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
    const target = ctx.viewEl.querySelector(`[data-task-id="${escSel}"]`);
    if (target instanceof HTMLElement) target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }
  if (act === 'detail') {
    const id = btn.dataset.id ?? '';
    if (!id) return;
    if (ctx.openTasks.has(id)) { ctx.openTasks.delete(id); ctx.render(); }
    else { ctx.openTasks.add(id); void ctx.loadDetail(id); }
    return;
  }
  if (act === 'jump-feed') { ctx.tab = 2; ctx.boardView = 'stream'; ctx.boardFilter = 'all'; ctx.boardTicket = null; ctx.boardLimit = 40; ctx.render(); return; }
  if (act === 'jump-ticket') {
    const id = btn.dataset.id ?? '', targetRow = id ? rowsOf(ctx.last, true).find((r) => r.id === id) : undefined;
    if (targetRow && isArchivedRow(targetRow)) ctx.showDone = true;
    ctx.tab = 2; ctx.boardView = 'stream'; ctx.boardFilter = 'all'; ctx.boardTicket = id || null; ctx.boardLimit = 40;
    if (id) ctx.openMs.add(id);
    ctx.render(); return;
  }
  if (act === 'bview') { ctx.boardView = btn.dataset.mode === 'digest' ? 'digest' : 'stream'; ctx.boardLimit = 40; ctx.render(); return; }
  if (act === 'bfilter') { ctx.boardFilter = btn.dataset.mode === 'warn' || btn.dataset.mode === 'active' || btn.dataset.mode === 'done' ? btn.dataset.mode : 'all'; ctx.boardLimit = 40; ctx.render(); return; }
  if (act === 'clear-tk') { ctx.boardTicket = null; ctx.render(); return; }
  if (act === 'ftk') { const id = btn.dataset.id ?? ''; ctx.boardTicket = ctx.boardTicket === id ? null : id; ctx.render(); return; }
  if (act === 'ms') { const id = btn.dataset.id ?? ''; if (ctx.openMs.has(id)) ctx.openMs.delete(id); else ctx.openMs.add(id); ctx.render(); return; }
  if (act === 'tl') { const seq = Number(btn.dataset.seq); if (ctx.openStream.has(seq)) ctx.openStream.delete(seq); else ctx.openStream.add(seq); ctx.render(); return; }
  if (act === 'day') { ctx.scoreKey = !btn.dataset.key || btn.dataset.key === 'live' ? null : btn.dataset.key; ctx.render(); return; }
  if (act === 'smode') { ctx.scoreMode = btn.dataset.mode === 'executor' ? 'executor' : 'version'; ctx.render(); return; }
  if (act === 'shost') { ctx.scoreHost = btn.dataset.host || 'all'; ctx.scoreKey = null; ctx.render(); return; }
  if (act === 'sdim') { const id = btn.dataset.id ?? ''; if (ctx.openDims.has(id)) ctx.openDims.delete(id); else ctx.openDims.add(id); ctx.render(); }
}
