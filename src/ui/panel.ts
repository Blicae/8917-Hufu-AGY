/// <reference lib="dom" />
import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import {
  ACTIVE, HOLD, HOT, boardHTML, bulletinTodayOf, canvasRows, clean, contextBand, dur, esc, hostTxt, historyTicketCount,
  num, num0, overviewHTML, progressRows, rowsOf, safeHttpUrl, translate, visibleBulletinsOf as filterBulletins,
  type Lang, type Row, type Snap,
} from './views.ts';
import { createPanorama, overviewControls, panoramaHTML, streamsOf } from './panorama.ts';
import { guardDockHTML, planHTML, policyHTML, routeStagesHTML, runtimeHTML, scoreHTML } from './views-tabs.ts';
import { createWizardState, reduceWizard, wizardHTML } from './wizard.ts';
import {
  asSnap, autopilotBriefHTML, autopilotChrome, canSwitchWorkspace, clockSec, dispatchPanelAction, replaceScrollContent, taskDetailHTML as renderTaskDetailHTML, unpack, updateCapsuleHTML, workspaceButtons,
  type DetailBody, type PanelActionContext, type PanelSnap, type ToolBody,
} from './panel-actions.ts';
declare const __HUFU_LOGO_URI__: string | undefined;
declare const __HUFU_VERSION__: string | undefined;
const PANEL_VERSION = typeof __HUFU_VERSION__ === 'string' && __HUFU_VERSION__ ? __HUFU_VERSION__ : '0.2.7';
let lang: Lang = (() => {
  try { const saved = window.localStorage.getItem('hufu.lang'); if (saved === 'zh' || saved === 'en') return saved; } catch {}
  return (navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en';
})();
const t = (k: string): string => translate(lang, k);
const mount = document.getElementById('app');
if (!mount) throw new Error('missing #app');
const board: HTMLElement = mount;
function bulletinMax(s: Snap): number { return (s.bulletin ?? []).reduce((m, b) => Math.max(m, b.seq), 0); }
let canLink = false, connected = false, pending = false, again = false, refreshing = false, tab = 0;
let debtOpen = false, briefOpen = false, showRel = false, showDone = false, hostPopOpen = false, wsPopOpen = false, apPopOpen = false, updateOpen = false;
let isGlobalSurface = false, selectedWorkspace: string | null = null, selectedCampaign: string | null = null;
let lastWorkspaceId: string | null = null;
let boardView: 'stream' | 'digest' = 'stream', boardFilter: 'all' | 'active' | 'warn' | 'done' = 'all', boardTicket: string | null = null, boardLimit = 40;
let scoreMode: 'version' | 'executor' = 'version', showLegacy = false, scoreKey: string | null = null, scoreHost = 'all', rawCfgOpen = false, rbOpen = '';
let guardPinned: boolean | null = null;
let docSeq = 0;
let docPreview: { title: string; text: string; err?: string } | null = null;
let drawerOpen = true, surfacePreference: 'auto' | 'wide' | 'narrow' = 'auto';
let wizard = createWizardState();
const panCtrl = createPanorama();
const expandedCards = new Set<string>();
let flashTicketId: string | null = null;
let flashTimer: ReturnType<typeof setTimeout> | undefined;
const openTasks = new Set<string>(), openGates = new Set<string>(), openMrFiles = new Set<string>(), openMs = new Set<string>(), openStream = new Set<number>(), openDims = new Set<string>();
const detailCache = new Map<string, { data?: DetailBody | null; loading?: boolean; err?: string }>();
let seenSeq = 0, booted = false, lastViewHtml = '', lastCanvasHtml = '', lastWizardHtml = '', lastDocHtml = '', lastSyncIso = '', timer: ReturnType<typeof setTimeout> | undefined, last: PanelSnap = {};
let connState: 'ok' | 'lost' = 'ok', pollFails = 0;
const app = new App({ name: 'Hufu', version: PANEL_VERSION }, {});
type ThemePref = 'auto' | 'light' | 'dark';
let themePref: ThemePref = (() => {
  try {
    const v = window.localStorage.getItem('hufu.theme');
    return v === 'light' || v === 'dark' || v === 'auto' ? v : 'auto';
  } catch { return 'auto'; }
})();
let hostTheme: 'light' | 'dark' | null = null;
const mediaDark = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
const resolvedTheme = (): 'light' | 'dark' => themePref === 'auto' ? (hostTheme ?? (mediaDark?.matches ? 'dark' : 'light')) : themePref;
let liveUiToken = ((window as Window & { __HUFU_UI_TOKEN__?: string }).__HUFU_UI_TOKEN__ ?? '');
const uiToken = (): string => liveUiToken;
async function refreshUiToken(): Promise<boolean> {
  try {
    const r = await app.readServerResource({ uri: 'ui://hufu/panel' }) as { contents?: Array<{ text?: string }> };
    const m = (r?.contents?.[0]?.text ?? '').match(/__HUFU_UI_TOKEN__="([0-9a-f]{32})"/i);
    if (m?.[1] && m[1] !== liveUiToken) { liveUiToken = m[1]; return true; }
  } catch {}
  return false;
}
async function callUiTool(name: string, args: Record<string, unknown>): Promise<ToolBody> {
  const res = await app.callServerTool({ name, arguments: { _ui_token: uiToken(), ...args } }) as ToolBody;
  if (!res.isError) return res;
  const errTxt = `${String((res.structuredContent as { error?: unknown } | undefined)?.error ?? '')} ${(res.content ?? []).map((c) => c.text ?? '').join(' ')}`;
  if (/token_stale/i.test(errTxt) && await refreshUiToken()) return await app.callServerTool({ name, arguments: { _ui_token: uiToken(), ...args } }) as ToolBody;
  return res;
}
const readCaps = (): void => {
  const c = app.getHostCapabilities();
  canLink = Boolean(c?.openLinks);
  isGlobalSurface = connected && !c?.message && !c?.updateModelContext;
};
type HostPaint = { theme?: 'light' | 'dark'; styles?: { variables?: Parameters<typeof applyHostStyleVariables>[0] } };
const brandLogoHtml = typeof __HUFU_LOGO_URI__ === 'string' && __HUFU_LOGO_URI__
  ? `<img class="brand-logo" src="${__HUFU_LOGO_URI__}" alt="虎符" width="26" height="26">`
  : '';
board.innerHTML = `<div class="hufu"><header class="hdr"><div class="brand">${brandLogoHtml}<h1>虎符</h1><span class="ver-pill" id="ver-pill">v${esc(PANEL_VERSION)}</span><button type="button" class="ap-pill" id="ap-pill" data-act="ap-pop" aria-expanded="false" hidden></button><span class="repo" id="repo"></span></div><div class="hdr-right"><button type="button" class="launch-btn" data-act="wizard-open">30 秒发车</button><button type="button" class="surface-btn" id="surface-btn" data-act="surface-toggle">切屏</button><span class="upd-pill" id="upd-pill" hidden></span><button type="button" class="host-pill" id="host-pill" data-act="host-health" hidden></button><span class="hdr-meta" id="hdr-meta">连接中</span><span class="sync-clock-bar"><span id="now-clock">现在 --:--:--</span><span class="sync-live" id="sync-live" hidden></span><span class="sync-ts" id="sync-ts">上次刷新 --:--:--</span><button type="button" class="refresh-btn" id="refresh-btn" data-act="refresh" title="立即对账刷新" aria-label="刷新">↻</button></span><button type="button" class="lang-btn" id="lang-btn" data-act="lang" title="中文 / English">中</button><button type="button" class="theme-btn" id="theme-btn" data-act="theme" title="切换主题：跟随宿主/系统 / 暖白 / 暖暗"></button></div></header>
<div class="host-pop ap-pop" id="ap-pop" hidden></div><div class="host-pop" id="ws-pop" hidden></div><div class="host-pop" id="host-pop" hidden></div>
<div class="conn-banner hidden" id="conn-banner"></div><p class="link-note" id="link-note"></p><div class="guard-dock" id="guard-dock"></div>
<div class="workspace-shell" id="workspace-shell"><section class="canvas-pane" id="canvas-pane" aria-label="路线与波次矩阵" hidden></section><aside class="side-drawer" id="side-drawer"><nav class="tabs-bar" id="tabs" role="tablist"><button type="button" class="tab on" data-tab="0" role="tab" aria-selected="true"><span class="tab-label">总览</span></button><button type="button" class="tab" data-tab="1" role="tab" aria-selected="false"><span class="tab-label">计划书</span></button><button type="button" class="tab" data-tab="2" role="tab" aria-selected="false"><span class="tab-label">战报</span> <span id="tl-badge" class="tab-badge"></span><span id="tl-dot" class="tab-dot hidden"></span></button><button type="button" class="tab" data-tab="3" role="tab" aria-selected="false"><span class="tab-label">评分</span> <span id="sc-num" class="tab-badge"></span></button><button type="button" class="tab" data-tab="4" role="tab" aria-selected="false"><span class="tab-label">策略</span></button></nav><main class="body" id="view" role="tabpanel"></main></aside><button type="button" class="drawer-ear" id="drawer-ear" data-act="drawer-toggle" hidden>收起侧栏</button></div><div id="wizard-root"></div><div id="doc-root"></div></div>`;
const need = (id: string): HTMLElement => { const n = document.getElementById(id); if (!n) throw new Error(`missing #${id}`); return n; };
const repoEl = need('repo'), verEl = need('ver-pill'), apEl = need('ap-pill'), apPopEl = need('ap-pop'), hostPillEl = need('host-pill'), hostPopEl = need('host-pop'), wsPopEl = need('ws-pop'), metaEl = need('hdr-meta'), liveEl = need('sync-live'), syncEl = need('sync-ts'), nowEl = need('now-clock'), connEl = need('conn-banner'), refreshEl = need('refresh-btn'), langBtn = need('lang-btn'), themeEl = need('theme-btn'), linkEl = need('link-note'), tabsEl = need('tabs'), viewEl = need('view'), tlBadgeEl = need('tl-badge'), dotEl = need('tl-dot'), scEl = need('sc-num');
const surfaceBtn = need('surface-btn'), updEl = need('upd-pill'), guardDockEl = need('guard-dock'), canvasEl = need('canvas-pane'), sideDrawerEl = need('side-drawer'), drawerEarEl = need('drawer-ear'), wizardRootEl = need('wizard-root'), docRootEl = need('doc-root');
const applyTheme = (): void => {
  const eff = resolvedTheme();
  document.documentElement.setAttribute('data-theme', eff);
  document.documentElement.setAttribute('data-theme-pref', themePref);
  try { applyDocumentTheme(eff); } catch {}
  themeEl.textContent = themePref === 'auto' ? '◐ 跟随' : themePref === 'light' ? '☀ 暖白' : '☾ 暖暗';
  themeEl.title = `当前：${themePref === 'auto' ? `跟随宿主/系统 (${eff === 'dark' ? '暗色' : '浅色'})` : themePref === 'light' ? '锁定暖白' : '锁定暖暗'} · 点击切换`;
  themeEl.setAttribute('aria-pressed', themePref !== 'auto' ? 'true' : 'false');
};
const applyCtx = (ctx?: HostPaint | null): void => {
  if (ctx?.theme === 'dark' || ctx?.theme === 'light') hostTheme = ctx.theme;
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  applyTheme();
};
mediaDark?.addEventListener?.('change', () => { if (themePref === 'auto' && !hostTheme) applyTheme(); });
applyTheme();
const tabBtns = (): HTMLButtonElement[] => [...tabsEl.querySelectorAll<HTMLButtonElement>(':scope > .tab')];
const applyLang = (): void => {
  const labels = [t('navOverview'), lang === 'zh' ? '计划书' : 'Plan', t('navFeed'), t('navScore'), t('navPolicy')];
  tabBtns().forEach((b, i) => {
    const label = b.querySelector('.tab-label');
    if (label) label.textContent = labels[i] ?? '';
  });
  langBtn.textContent = lang === 'zh' ? '中' : 'EN';
  langBtn.setAttribute('aria-pressed', lang === 'en' ? 'true' : 'false');
  refreshEl.title = t('refresh');
  refreshEl.setAttribute('aria-label', t('refresh'));
};
applyLang();
const visibleBulletinsOf = (s: Snap, rows: Row[]) => filterBulletins(s, rows, showDone);
function syncChrome(rows: Row[]): void {
  const repo = [last.repo || '当前仓库', last.target_branch].filter(Boolean).join(' · ');
  const wsList = last.workspaces ?? [];
  const wsCanSwitch = canSwitchWorkspace(isGlobalSurface, last, selectedWorkspace);
  const showWsSwitcher = (isGlobalSurface && wsList.length > 1) || (Boolean(last.unbound) && !selectedWorkspace && wsList.length > 0);
  if (showWsSwitcher) {
    repoEl.removeAttribute('title');
    repoEl.innerHTML = `<button type="button" class="repo-btn" data-act="ws-toggle" aria-expanded="${wsPopOpen ? 'true' : 'false'}" title="切换观测项目（各项目库物理隔离）">${esc(repo)} ▾</button>`;
    if (wsPopOpen) {
      wsPopEl.hidden = false;
      wsPopEl.innerHTML = workspaceButtons(wsList);
    } else {
      wsPopEl.hidden = true;
    }
  } else {
    wsPopOpen = false;
    wsPopEl.hidden = true;
    if (repoEl.textContent !== repo || repoEl.children.length > 0) repoEl.textContent = repo;
    if (!wsCanSwitch && !last.unbound) repoEl.title = '已锁定当前工作区（切换多项目请打开左侧栏虎符总看板）';
    else repoEl.removeAttribute('title');
  }
  const hostCounts = new Map<string, number>();
  for (const r of rows) {
    if (!ACTIVE.has(r.state)) continue;
    const h = hostTxt(r.host);
    hostCounts.set(h, (hostCounts.get(h) ?? 0) + 1);
  }
  const hasHold = (last.cards ?? []).length > 0 || rows.some((r) => HOLD.has(r.state));
  const hasRun = rows.some((r) => ACTIVE.has(r.state));
  const hasReady = rows.some((r) => r.state === 'ready_to_merge');
  const hostLine = [...hostCounts.entries()].map(([k, v]) => `${k} ${v}`).join(' · ');
  const tone = hasHold ? 'human' : hasRun ? 'run' : hasReady ? 'live' : '';
  const statusText = hasHold ? `待拍板 ${(last.cards ?? []).length || rows.filter((r) => HOLD.has(r.state)).length}` : hostLine || (hasReady ? '待合入' : '待命中');
  if (tone) metaEl.setAttribute('data-tone', tone); else metaEl.removeAttribute('data-tone');
  const dotCls = hasHold ? 'warn' : hasRun ? 'accent' : hasReady ? 'ready' : '';
  const dotHtml = dotCls ? `<span class="dot ${dotCls}"></span>` : '';
  metaEl.innerHTML = `${dotHtml}<span>${esc(statusText)}</span>`;
  const hh = last.host_health;
  if (hh && typeof hh.mem_avail_gib === 'number' && typeof hh.mem_total_gib === 'number') {
    const zDot = hh.zone === 'red' ? 'err' : hh.zone === 'yellow' ? 'warn' : 'accent';
    const inF = typeof hh.in_flight === 'number' ? hh.in_flight : 0;
    hostPillEl.hidden = false;
    hostPillEl.className = `host-pill zone-${esc(hh.zone || 'green')}`;
    hostPillEl.setAttribute('aria-expanded', hostPopOpen ? 'true' : 'false');
    hostPillEl.innerHTML = `<span class="dot ${zDot}"></span><span>内存余 ${esc(num(hh.mem_avail_gib))}/${esc(num(hh.mem_total_gib))}G · 在飞 ${esc(String(inF))}</span>`;
    if (hostPopOpen) {
      const loadStr = hh.load1 != null && hh.load_ratio != null ? `${num(hh.load1)} (${num(hh.load_ratio)}x/核)` : 'N/A';
      hostPopEl.hidden = false;
      hostPopEl.innerHTML = `<span><b>${esc(hostTxt(hh.host))}</b> · 状态 ${esc(hh.zone)}${hh.reason ? ` (${esc(hh.reason)})` : ''}</span><span>磁盘余 ${esc(num(hh.disk_avail_gib ?? 0))}G (${esc(num(hh.disk_used_pct ?? 0))}% 已用)</span><span>负载 ${esc(loadStr)} · ${esc(String(hh.cpu_cores ?? 0))} 核</span><span>60s 429: ${esc(String(hh.recent_429_count_60s ?? 0))}</span>`;
    } else {
      hostPopEl.hidden = true;
    }
  } else {
    hostPillEl.hidden = true;
    hostPopEl.hidden = true;
  }
  const syncLabel = connState === 'ok'
    ? (last.synced_at || lastSyncIso ? `上次刷新 ${clockSec(last.synced_at || lastSyncIso)}` : '上次刷新 --:--:--')
    : '已断开';
  syncEl.classList.toggle('disconnected', connState !== 'ok');
  if (syncEl.textContent !== syncLabel) syncEl.textContent = syncLabel;
  const verMismatch = Boolean(last.server_version && last.server_version !== PANEL_VERSION);
  const driftNotice = last.mcp_drift?.stale
    ? `⚠️ MCP 版本漂移：插件磁盘已更新至 ${last.mcp_drift.disk_version ?? 'unknown'}，当前 MCP 进程仍为 ${last.mcp_drift.running_version}，请在 Customizations 中关闭并重新开启 hufu-agy 重载后再操作（只读看板可继续查看，写入已被拦截）`
    : null;
  const verText = verMismatch ? `v${PANEL_VERSION} ≠ v${last.server_version}` : `v${PANEL_VERSION}`;
  if (verEl.textContent !== verText) verEl.textContent = verText;
  verEl.classList.toggle('warn', verMismatch);
  const apChrome = autopilotChrome(last, apPopOpen, connState === 'ok');
  apEl.hidden = !apChrome.show;
  apEl.title = apChrome.title;
  if (apEl.innerHTML !== apChrome.pill) apEl.innerHTML = apChrome.pill;
  apEl.setAttribute('aria-expanded', apPopOpen && apChrome.show ? 'true' : 'false');
  apPopEl.hidden = !(apPopOpen && apChrome.show);
  if (apPopEl.innerHTML !== apChrome.pop) apPopEl.innerHTML = apChrome.pop;
  const hotNow = rows.some((r) => HOT.has(r.state)) || Boolean(last.autopilot?.active);
  liveEl.hidden = connState !== 'ok';
  liveEl.classList.toggle('fly', connState === 'ok' && hotNow);
  liveEl.classList.toggle('idle', connState === 'ok' && !hotNow);
  if (connState === 'lost') {
    connEl.className = 'conn-banner';
    connEl.innerHTML = '<span>MCP 重连中，正在无感自动恢复…</span><button type="button" class="conn-retry" data-act="reconnect">立即重试</button>';
  } else if (driftNotice) {
    connEl.className = 'conn-banner drift-banner';
    connEl.textContent = driftNotice;
  } else if (verMismatch) {
    connEl.className = 'conn-banner';
    connEl.textContent = '面板与 MCP 后端版本不一致，请重启 MCP 或重新打开虎符面板';
  } else {
    connEl.className = 'conn-banner hidden';
    connEl.textContent = '';
  }
  // 顶栏提示优先级锁死：断线 > MCP 漂移 > 版本不一致 > 远端更新；漂移期只亮重载横幅、隐藏更新胶囊。
  const updHtml = updateCapsuleHTML(last, updateOpen, connState === 'ok' && !last.mcp_drift?.stale && !verMismatch);
  if (updEl.innerHTML !== updHtml) updEl.innerHTML = updHtml;
  updEl.hidden = !updHtml;
  refreshEl.classList.toggle('spin', refreshing);
  tabBtns().forEach((b, i) => { const on = i === tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
  const { visibleB } = visibleBulletinsOf(last, rows);
  const bLen = bulletinTodayOf(last);
  const bStr = bLen > 0 ? String(bLen) : '';
  if (tlBadgeEl.textContent !== bStr) tlBadgeEl.textContent = bStr;
  dotEl.classList.toggle('hidden', !(booted && tab !== 2 && visibleB.some((b) => b.seq > seenSeq)));
  const live = (last.scorecard_by_host?.all ?? last.scorecard ?? []).find((day) => day.live) ?? (last.scorecard_by_host?.all ?? last.scorecard ?? []).at(-1);
  const scStr = live && live.runs > 0 ? num(live.avg) : '';
  if (scEl.textContent !== scStr) scEl.textContent = scStr;
}
function accept(snap: PanelSnap): void {
  if (!snap.unbound && snap.workspace_id) lastWorkspaceId = snap.workspace_id;
  const first = !booted;
  const prevWs = last.workspace_id;
  const sameWs = Boolean(prevWs && snap.workspace_id && prevWs === snap.workspace_id);
  const isPartial = snap.bulletin === undefined && snap.scorecard === undefined && !snap.unbound;
  last = sameWs && isPartial ? { ...last, ...snap } : snap;
  lastSyncIso = snap.synced_at || new Date().toISOString();
  if (prevWs !== snap.workspace_id) {
    detailCache.clear(); openTasks.clear(); openGates.clear(); openMrFiles.clear(); openMs.clear(); openStream.clear(); openDims.clear();
    boardTicket = null; scoreKey = null; hostPopOpen = false; apPopOpen = false; rbOpen = ''; seenSeq = bulletinMax(snap);
    docPreview = null;
    wizard = createWizardState();
    selectedCampaign = null;
    selectedStream = panoramaTicket = progressTicket = null;
    docSeq += 1;
  }
  if (first && !isPartial) { seenSeq = bulletinMax(snap); booted = true; }
}
const taskDetailHTML = (r: Row): string => {
  const det = detailCache.get(r.id)?.data;
  const gate = r.state === 'ready_to_merge' ? (det?.merge_gate ?? r.gate ?? null) : null;
  const dotTone = gate?.tone === 'err' ? 'err' : gate?.tone === 'warn' ? 'warn' : r.state === 'merged' ? 'ok' : r.state === 'ready_to_merge' ? 'ready' : 'accent';
  return renderTaskDetailHTML(r, { detailCache, canLink, lang, openMrFiles, openGates, gate, dotTone });
};
let docScale = 100;
const closedPlanWaves = new Set<string>();
function docPreviewHTML(): string {
  if (!docPreview) return '';
  const note = docPreview.err ? `<p class="doc-err">${esc(docPreview.err)}</p>` : '';
  const px = (12 * docScale / 100).toFixed(1);
  return `<div class="modal-veil doc-veil"><section class="doc-pop" role="dialog" aria-modal="true" aria-label="${esc(docPreview.title)}"><div class="doc-pop-hd"><b>${esc(docPreview.title)}</b><div class="doc-zoom"><button type="button" data-act="doc-zoom" data-id="-15" aria-label="缩小字号">A-</button><button type="button" data-act="doc-zoom" data-id="reset">${docScale}%</button><button type="button" data-act="doc-zoom" data-id="15" aria-label="放大字号">A+</button><button type="button" data-act="doc-close">${esc(t('close'))}</button></div></div>${note}<pre style="font-size:${px}px" class="doc-pre">${esc(docPreview.text)}</pre></section></div>`;
}
let selectedStream: string | null = null, panoramaTicket: string | null = null;
let progressTicket: string | null = null;
let showHistory = false, workloadOpen = false, parkedOpen = false, showDrafts = false;
const wideSurface = () => window.innerWidth > 520 && (surfacePreference === 'wide' || (surfacePreference === 'auto' && (isGlobalSurface || window.innerWidth > 900)));
function stateDocButtons(s: Snap): string {
  const ho = s.guard?.handoff, file = String(ho?.file_path ?? '').replace(/\\/g, '/');
  const owner = ho?.owner && /^[0-9a-f]{6,24}$/i.test(ho.owner) && file.startsWith('.hufu/handoffs/') ? ho.owner.toLowerCase() : '';
  return `<button type="button" class="doc-pill" data-act="doc" data-doc="state">STATE</button><button type="button" class="doc-pill" data-act="doc" data-doc="handoff"${owner ? ` data-owner="${esc(owner)}"` : ''}>交接</button>`;
}
function guardIsOpen(): boolean {
  const guard = last.guard ?? {};
  const ctxTok = typeof guard.context_tokens === 'number' && guard.context_tokens > 0 ? guard.context_tokens : null;
  const band = contextBand(guard, num0(guard.compactions), ctxTok);
  return guardPinned ?? (num0(guard.prior_debt) > 0 || band.level === 'critical');
}
function panoramaDetailHTML(active: Row): string {
  return `<article class="grp-card canvas-detail" id="pan-ticket-detail" data-task-id="${esc(active.id)}"><div class="grp-hd"><b><code class="tk-id">${esc(active.id)}</code> ${clean(active.title)}</b><button type="button" class="text-link" data-act="pan-close">${esc(t('close'))}</button></div>${taskDetailHTML(active)}</article>`;
}
function canvasHTML(s: Snap): string {
  if (!wideSurface() || s.unbound) return '';
  const scoped = canvasRows(s, showHistory);
  const streams = streamsOf(s, scoped), streamId = streams.some((stream) => stream.id === selectedStream) ? selectedStream : null;
  return `${overviewControls(streams, streamId, lang, showHistory, historyTicketCount(s))}${panoramaHTML(s, scoped, streams, streamId, expandedCards, lang, showHistory, { expanded: expandedCards, flashId: flashTicketId, detailOf: (row) => taskDetailHTML(row), campaignId: selectedCampaign })}`;
}
function overview(s: Snap, rows: Row[]): string {
  if (s.unbound) {
    const wsList = s.workspaces ?? [];
    const projects = wsList.length ? `<div class="ws-grid" role="group" aria-label="已登记工作区">${workspaceButtons(wsList)}</div>` : '';
    return `<div class="ov-id"><b>未绑定项目工作区</b></div><p class="editorial-lead">${projects ? '请选择要观测的项目。' : '请在当前项目会话调用一次虎符工具以绑定工作区。'}</p>${projects}`;
  }
  const wide = wideSurface();
  const scoped = canvasRows(s, showHistory);
  const streams = streamsOf(s, scoped), streamId = streams.some((stream) => stream.id === selectedStream) ? selectedStream : null;
  const active = !wide ? scoped.find((r) => r.id === panoramaTicket && (streamId === null || r.streamId === streamId)) : undefined;
  return `${overviewHTML(s, rows, {
    lang, t, showDone, guardPinned, debtOpen, briefOpen, showRel, openTasks, docButtons: stateDocButtons(s), streamId, taskDetailHTML,
    canLink, connLost: connState !== 'ok', todayLabel: lang === 'zh' ? '今日推进' : 'Moved today', workloadOpen, parkedOpen,
    controls: wide ? '' : overviewControls(streams, streamId, lang, showHistory, historyTicketCount(s)), panorama: null,
    selectedDetail: active ? panoramaDetailHTML(active) : '',
    runtime: runtimeHTML(s, progressRows(s, showHistory), { lang, openTasks, taskDetailHTML, streamId, showHistory, progressTicket, wide }),
    routes: routeStagesHTML(scoped, streamId, s.plan?.streams),
  })}${autopilotBriefHTML(s)}`;
}
function viewHTML(rows: Row[]): string {
  let body: string;
  if (tab === 2) {
    const feed = visibleBulletinsOf(last, rows);
    const emptyDigestMsg = !showDone && feed.hiddenFeedCount > 0 ? `${esc(t('feedFold'))} ${feed.hiddenFeedCount} ${esc(t('feedFoldTail'))}` : esc(t('digestEmpty'));
    body = boardHTML(last, rows, { lang, t, showDone, boardView, boardFilter, boardTicket, boardLimit, openMs, openStream, feed, emptyDigestMsg });
  } else if (tab === 1) body = planHTML(last, rowsOf(last, true), closedPlanWaves, selectedCampaign);
  else if (tab === 3) body = scoreHTML(last, rows, { lang, t, scoreMode, showLegacy, scoreKey, scoreHost, openDims });
  else if (tab === 4) body = policyHTML(last, rawCfgOpen, t, showDrafts, rbOpen);
  else body = overview(last, rows);
  return body;
}
const stripElapsed = (html: string): string => html.replace(/<span class="tick-elapsed" data-elapsed="\d+">[^<]*<\/span>/g, '<span class="tick-elapsed"></span>');
function render(): void {
  if (connected) readCaps();
  const wide = wideSurface();
  board.classList.toggle('surface-wide', wide); board.classList.toggle('surface-narrow', !wide);
  board.dataset.surface = wide ? 'panorama' : 'sidebar';
  surfaceBtn.textContent = wide ? '切至 428px 侧栏' : '展开同屏沙盘 ↗';
  sideDrawerEl.classList.toggle('closed', wide && !drawerOpen);
  drawerEarEl.textContent = drawerOpen ? '收起侧栏' : '展开侧栏';
  drawerEarEl.hidden = !wide;
  canvasEl.hidden = !wide;
  if (booted && tab === 2) seenSeq = Math.max(seenSeq, bulletinMax(last));
  const rows = rowsOf(last);
  syncChrome(rows);
  guardDockEl.innerHTML = guardDockHTML(last, stateDocButtons(last), guardIsOpen());
  const nextHtml = viewHTML(rows);
  if (stripElapsed(nextHtml) !== stripElapsed(lastViewHtml)) { lastViewHtml = nextHtml; replaceScrollContent(viewEl, nextHtml); }
  const nextCanvas = canvasHTML(last);
  if (nextCanvas !== lastCanvasHtml) { lastCanvasHtml = nextCanvas; replaceScrollContent(canvasEl, nextCanvas); }
  panCtrl.mount(wide && !last.unbound ? canvasEl.querySelector<HTMLElement>('.pan-viewport') : null);
  if (wide && !last.unbound) requestAnimationFrame(() => panCtrl.syncWires());
  const nextWizard = wizardHTML(last, wizard, rowsOf(last, true));
  if (nextWizard !== lastWizardHtml) { lastWizardHtml = nextWizard; wizardRootEl.innerHTML = nextWizard; }
  const nextDoc = docPreviewHTML();
  if (nextDoc !== lastDocHtml) { lastDocHtml = nextDoc; docRootEl.innerHTML = nextDoc; }
  ensureTick();
}
async function loadDetail(id: string): Promise<void> {
  if (!id) return;
  const activeWs = selectedWorkspace || lastWorkspaceId || '';
  if (activeWs && activeWs !== last.workspace_id) return;
  const entry = { ...detailCache.get(id), loading: true, err: '' };
  detailCache.set(id, entry); render();
  try {
    const res = await callUiTool('hufu_ui_ticket_detail', { ticket_id: id, ...(activeWs ? { workspace: activeWs } : {}) });
    if (detailCache.get(id) !== entry) return;
    detailCache.set(id, res.isError ? { loading: false, err: res.content?.[0]?.text || '加载失败' } : { loading: false, data: (res.structuredContent ?? null) as DetailBody | null });
  } catch {
    if (detailCache.get(id) !== entry) return;
    detailCache.set(id, { loading: false, err: '加载失败' });
  }
  render();
}
async function openDoc(doc: string, owner?: string): Promise<void> {
  if (doc !== 'state' && doc !== 'handoff') return;
  const activeWs = selectedWorkspace || lastWorkspaceId || '';
  if (activeWs && activeWs !== last.workspace_id) return;
  const seq = ++docSeq;
  const title = doc === 'state' ? 'STATE.md' : 'HANDOFF.md';
  docPreview = { title, text: t('docLoading') }; render();
  try {
    const args: Record<string, string> = { doc };
    if (doc === 'handoff' && owner && /^[0-9a-f]{6,24}$/i.test(owner)) args.owner = owner.toLowerCase();
    if (activeWs) args.workspace = activeWs;
    const res = await callUiTool('hufu_ui_doc_preview', args);
    if (seq !== docSeq || activeWs !== (selectedWorkspace || lastWorkspaceId || '')) return;
    if (res.isError) docPreview = { title, text: '', err: res.content?.[0]?.text || t('docFail') };
    else {
      const sc = res.structuredContent && typeof res.structuredContent === 'object' ? res.structuredContent as { text?: string; truncated?: boolean } : {};
      const text = typeof sc.text === 'string' ? sc.text : (res.content?.[0]?.text ?? '');
      docPreview = { title, text: sc.truncated ? `${text}\n${t('docTrunc')}` : text };
    }
  } catch {
    if (seq !== docSeq || activeWs !== (selectedWorkspace || lastWorkspaceId || '')) return;
    docPreview = { title, text: '', err: t('docFail') };
  }
  render();
}
function nextPollMs(): number {
  if (connState === 'lost' || pollFails > 0) return Math.min(8000, 2000 * Math.max(1, pollFails));
  const rows = rowsOf(last);
  const hot = rows.some((r) => HOT.has(r.state)) || Boolean(last.autopilot?.active);
  const warm = (last.cards ?? []).length > 0 || rows.some((r) => r.state === 'ready_to_merge' || r.state === 'queued' || HOLD.has(r.state));
  return hot ? 1500 : warm ? 3000 : 8000;
}
const arm = (): void => {
  if (pending || document.hidden || timer) return;
  timer = setTimeout((): void => { timer = undefined; void poll(); }, nextPollMs());
};
let againForce = false;
let tickTimer: ReturnType<typeof setInterval> | undefined;
const stopTick = (): void => { if (tickTimer) { clearInterval(tickTimer); tickTimer = undefined; } };
function tickElapsed(): void {
  if (document.hidden || connState !== 'ok') return;
  nowEl.textContent = `现在 ${clockSec()}`;
  for (const node of document.querySelectorAll<HTMLElement>('.tick-elapsed')) {
    if (node.offsetParent === null) continue;
    const base = Number(node.dataset.elapsed);
    if (!Number.isFinite(base)) continue;
    const sync = Date.parse(node.dataset.sync || last.synced_at || lastSyncIso || '');
    const extra = Number.isFinite(sync) ? Math.max(0, Math.floor((Date.now() - sync) / 1000)) : 0;
    const next = dur(base + extra);
    if (node.textContent !== next) node.textContent = next;
  }
}
function ensureTick(): void {
  if (document.hidden || connState !== 'ok') { stopTick(); return; }
  tickElapsed();
  if (!tickTimer) tickTimer = setInterval(tickElapsed, 1000);
}
async function poll(force = false): Promise<void> {
  if (document.hidden && !force) return;
  if (pending) { again = true; againForce = againForce || force; return; }
  pending = true;
  const activeWs = selectedWorkspace || lastWorkspaceId || '';
  const claiming = !isGlobalSurface && Boolean(last.unbound) && Boolean(selectedWorkspace);
  const prevConn = connState;
  if (force) { refreshing = true; syncChrome(rowsOf(last)); }
  try {
    const snap = unpack(await callUiTool('hufu_ui_poll', { ...(force ? { force: true } : {}), ...(activeWs ? { workspace: activeWs } : {}) }));
    if (activeWs === (selectedWorkspace || lastWorkspaceId || '')) {
      if (snap) {
        // A server fallback must not display a different project under the requested workspace.
        const matched = !activeWs || snap.unbound || snap.workspace_id === activeWs;
        accept(matched ? snap : {
          unbound: true, repo: '未绑定工作区', synced_at: snap.synced_at, server_version: snap.server_version,
          mcp_drift: snap.mcp_drift, workspaces: snap.workspaces?.map((w) => ({ ...w, current: false })),
        });
        if (claiming && (!matched || snap.unbound)) selectedWorkspace = null;
        pollFails = 0; connState = 'ok'; render();
      } else { if (claiming) selectedWorkspace = null; pollFails += 1; if (pollFails >= 2) connState = 'lost'; }
    }
  } catch { if (claiming) selectedWorkspace = null; pollFails += 1; if (pollFails >= 2) connState = 'lost'; }
  pending = false; refreshing = false;
  if (connState !== prevConn) render(); else syncChrome(rowsOf(last));
  ensureTick();
  if (again && !document.hidden) {
    const nextForce = againForce; again = false; againForce = false; void poll(nextForce); return;
  }
  again = false; againForce = false; arm();
}
async function openMr(url: string): Promise<void> {
  const safe = safeHttpUrl(url);
  if (!safe) { linkEl.textContent = '无效票据链接'; return; }
  try { const r = await app.openLink({ url: safe }); linkEl.textContent = r.isError ? '无法打开链接' : ''; }
  catch { linkEl.textContent = '无法打开链接'; }
}

document.addEventListener('visibilitychange', (): void => {
  if (document.hidden) { if (timer) { clearTimeout(timer); timer = undefined; } stopTick(); return; }
  ensureTick();
  void poll();
});
let focusTimer: ReturnType<typeof setTimeout> | undefined;
window.addEventListener('focus', (): void => {
  if (focusTimer) clearTimeout(focusTimer);
  focusTimer = setTimeout((): void => {
    focusTimer = undefined;
    if (document.hidden) return;
    if (timer) { clearTimeout(timer); timer = undefined; }
    void poll(true);
  }, 500);
});
let resizeFrame = 0;
window.addEventListener('resize', () => {
  cancelAnimationFrame(resizeFrame); resizeFrame = requestAnimationFrame(render);
});
function closeTopLayer(): boolean {
  if (wizard.planOpen) { wizard = reduceWizard(wizard, 'plan-close', '', last, rowsOf(last)); return true; }
  if (wizard.open) { wizard = reduceWizard(wizard, 'wizard-close', '', last, rowsOf(last)); return true; }
  if (docPreview) { docPreview = null; docSeq += 1; return true; }
  if (expandedCards.size > 0) { expandedCards.clear(); panoramaTicket = null; setTimeout(() => panCtrl.syncWires(), 240); return true; }
  if (panoramaTicket) { panoramaTicket = null; return true; }
  if (hostPopOpen || wsPopOpen || apPopOpen) { hostPopOpen = false; wsPopOpen = false; apPopOpen = false; return true; }
  return false;
}
function jumpToCanvasTicket(id: string): void {
  const inScope = canvasRows(last, showHistory).find((row) => row.id === id);
  const target = inScope ?? rowsOf(last, true).find((row) => row.id === id);
  if (!target) return;
  if (!inScope) showHistory = true;
  if (selectedStream !== null && target.streamId !== selectedStream) selectedStream = null;
  expandedCards.add(id);
  panoramaTicket = id;
  flashTicketId = id;
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { flashTicketId = null; }, 950);
  if (!detailCache.get(id)?.data && !detailCache.get(id)?.loading) void loadDetail(id);
  else render();
  requestAnimationFrame(() => { panCtrl.focusTicket(id); panCtrl.syncWires(); });
  setTimeout(() => panCtrl.syncWires(), 240);
}
board.addEventListener('mouseover', (e: MouseEvent): void => {
  if (!wideSurface()) return;
  const el = e.target instanceof Element ? e.target.closest<HTMLElement>('.war-tile[data-card-id], [data-hover-ticket], [data-hover-stream], [data-hover-campaign]') : null;
  if (!el) return;
  if (el.dataset.hoverCampaign) { panCtrl.highlightCampaign(el.dataset.hoverCampaign); return; }
  const tid = el.dataset.cardId || el.dataset.hoverTicket;
  if (tid) { panCtrl.highlightDeps(tid); return; }
  if (el.dataset.hoverStream) panCtrl.highlightStream(el.dataset.hoverStream);
});
board.addEventListener('mouseout', (e: MouseEvent): void => {
  if (!wideSurface()) return;
  const el = e.target instanceof Element ? e.target.closest<HTMLElement>('.war-tile[data-card-id], [data-hover-ticket], [data-hover-stream]') : null;
  if (!el) return;
  if (e.relatedTarget instanceof Node && el.contains(e.relatedTarget)) return;
  panCtrl.highlightDeps(null);
});
window.addEventListener('keydown', (ev: KeyboardEvent): void => {
  if (ev.key !== 'Escape' || !closeTopLayer()) return;
  ev.preventDefault();
  render();
});
const actionCtx: PanelActionContext = {
  get last() { return last; }, get wizard() { return wizard; }, set wizard(v) { wizard = v; },
  get lang() { return lang; }, set lang(v) { lang = v; }, get themePref() { return themePref; }, set themePref(v) { themePref = v; },
  get guardPinned() { return guardPinned; }, set guardPinned(v) { guardPinned = v; },
  get surfacePreference() { return surfacePreference; }, set surfacePreference(v) { surfacePreference = v; },
  get drawerOpen() { return drawerOpen; }, set drawerOpen(v) { drawerOpen = v; },
  get docScale() { return docScale; }, set docScale(v) { docScale = v; }, get docSeq() { return docSeq; }, set docSeq(v) { docSeq = v; },
  get docPreview() { return docPreview; }, set docPreview(v) { docPreview = v; },
  get selectedWorkspace() { return selectedWorkspace; }, set selectedWorkspace(v) { selectedWorkspace = v; },
  get wsPopOpen() { return wsPopOpen; }, set wsPopOpen(v) { wsPopOpen = v; },
  get selectedStream() { return selectedStream; }, set selectedStream(v) { selectedStream = v; },
  get panoramaTicket() { return panoramaTicket; }, set panoramaTicket(v) { panoramaTicket = v; },
  get progressTicket() { return progressTicket; }, set progressTicket(v) { progressTicket = v; },
  get showHistory() { return showHistory; }, set showHistory(v) { showHistory = v; },
  get workloadOpen() { return workloadOpen; }, set workloadOpen(v) { workloadOpen = v; },
  get parkedOpen() { return parkedOpen; }, set parkedOpen(v) { parkedOpen = v; },
  get showDrafts() { return showDrafts; }, set showDrafts(v) { showDrafts = v; },
  get debtOpen() { return debtOpen; }, set debtOpen(v) { debtOpen = v; },
  get briefOpen() { return briefOpen; }, set briefOpen(v) { briefOpen = v; }, get showRel() { return showRel; }, set showRel(v) { showRel = v; },
  get rawCfgOpen() { return rawCfgOpen; }, set rawCfgOpen(v) { rawCfgOpen = v; },
  get showLegacy() { return showLegacy; }, set showLegacy(v) { showLegacy = v; }, get showDone() { return showDone; }, set showDone(v) { showDone = v; },
  get boardLimit() { return boardLimit; }, set boardLimit(v) { boardLimit = v; },
  get boardTicket() { return boardTicket; }, set boardTicket(v) { boardTicket = v; }, get tab() { return tab; }, set tab(v) { tab = v; },
  get boardView() { return boardView; }, set boardView(v) { boardView = v; }, get boardFilter() { return boardFilter; }, set boardFilter(v) { boardFilter = v; },
  get selectedCampaign() { return selectedCampaign; }, set selectedCampaign(v) { selectedCampaign = v; }, get updateOpen() { return updateOpen; }, set updateOpen(v) { updateOpen = v; },
  get scoreKey() { return scoreKey; }, set scoreKey(v) { scoreKey = v; }, get scoreMode() { return scoreMode; }, set scoreMode(v) { scoreMode = v; },
  get scoreHost() { return scoreHost; }, set scoreHost(v) { scoreHost = v; }, get canLink() { return canLink; }, get isGlobalSurface() { return isGlobalSurface; },
  closedPlanWaves, openGates, openMrFiles, openTasks, openMs, openStream, openDims, detailCache, viewEl, panCtrl,
  render, applyTheme, applyLang, guardIsOpen, syncChrome, openDoc, poll, openMr, loadDetail, wideSurface,
  activeWorkspace: () => selectedWorkspace || lastWorkspaceId || '', callUiTool,
};
board.addEventListener('click', (ev: MouseEvent): void => {
  const t = ev.target;
  if (!(t instanceof Element)) return;
  if (t.closest('.wt-detail') && !t.closest('button')) return;
  if (t.classList.contains('modal-veil')) {
    if (t.classList.contains('doc-veil')) { docPreview = null; docSeq += 1; }
    else if (t.classList.contains('wizard-veil')) wizard = reduceWizard(wizard, 'wizard-close', '', last, rowsOf(last));
    else wizard = reduceWizard(wizard, 'plan-close', '', last, rowsOf(last));
    render();
    return;
  }
  // Each header toggle closes the other popover before rebuilding the clicked controls.
  if (!t.closest('[data-act="host-health"], [data-act="ws-toggle"]')) {
    if (hostPopOpen && !t.closest('#host-pop, [data-act="host-health"]')) { hostPopOpen = false; syncChrome(rowsOf(last)); }
    if (wsPopOpen && !t.closest('#ws-pop, [data-act="ws-toggle"]')) { wsPopOpen = false; syncChrome(rowsOf(last)); }
    if (apPopOpen && !t.closest('#ap-pop, [data-act="ap-pop"]')) { apPopOpen = false; syncChrome(rowsOf(last)); }
  }
  const btn = t.closest('[data-act], .tab');
  if (!(btn instanceof HTMLElement) || !board.contains(btn)) {
    if (panoramaTicket && t.closest('#canvas-pane, .panorama') && !t.closest('.canvas-detail')) {
      panoramaTicket = null; render();
    }
    return;
  }
  if (btn.classList.contains('tab')) {
    const idx = Number(btn.dataset.tab);
    if (Number.isInteger(idx) && idx >= 0 && idx <= 4 && idx !== tab) { tab = idx; render(); }
    return;
  }
  const act = btn.dataset.act ?? '';
  if (act === 'host-health') { hostPopOpen = !hostPopOpen; wsPopOpen = false; apPopOpen = false; syncChrome(rowsOf(last)); return; }
  if (act === 'ws-toggle') { if (!canSwitchWorkspace(isGlobalSurface, last, selectedWorkspace)) { wsPopOpen = false; syncChrome(rowsOf(last)); return; } wsPopOpen = !wsPopOpen; hostPopOpen = false; apPopOpen = false; syncChrome(rowsOf(last)); return; }
  if (act === 'ap-pop') { apPopOpen = !apPopOpen; hostPopOpen = false; wsPopOpen = false; syncChrome(rowsOf(last)); return; }
  if (act === 'rb-tab') { const id = btn.dataset.id ?? ''; rbOpen = rbOpen === id ? '' : id; render(); return; }
  if (act === 'pan-focus-active') { panCtrl.focusActiveWave(); return; }
  if (act === 'pan-ticket') {
    const id = btn.dataset.id ?? '';
    if (wideSurface() && btn.closest('.panorama')) {
      if (expandedCards.has(id)) { expandedCards.delete(id); render(); }
      else {
        expandedCards.add(id);
        panoramaTicket = id;
        if (!detailCache.get(id)?.data && !detailCache.get(id)?.loading) void loadDetail(id);
        else render();
      }
      setTimeout(() => panCtrl.syncWires(), 240);
      return;
    }
    if (wideSurface()) { jumpToCanvasTicket(id); return; }
    const r = canvasRows(last, showHistory).find((row) => row.id === id);
    if (!r) return;
    if (selectedStream !== null && r.streamId !== selectedStream) selectedStream = r.streamId;
    panoramaTicket = id; drawerOpen = true; tab = 0;
    if (!detailCache.get(id)?.data && !detailCache.get(id)?.loading) void loadDetail(id);
    else render();
    viewEl.scrollTop = 0;
    return;
  }
  if (act === 'progress-ticket') {
    const id = btn.dataset.id;
    if (!id) return;
    if (wideSurface()) { jumpToCanvasTicket(id); return; }
    progressTicket = progressTicket === id ? null : id;
    if (progressTicket && !detailCache.get(id)?.data && !detailCache.get(id)?.loading) void loadDetail(id);
    else render();
    return;
  }
  dispatchPanelAction(act, btn, actionCtx);
});

void (async (): Promise<void> => {
  let inputHadCwd = false;
  app.ontoolinput = (p): undefined => {
    const arg = (p as { arguments?: Record<string, unknown> } | undefined)?.arguments;
    inputHadCwd = Boolean(arg && typeof arg.cwd === 'string' && arg.cwd.trim());
    return undefined;
  };
  app.ontoolresult = (p: Parameters<NonNullable<App['ontoolresult']>>[0]): void => {
    const s = asSnap(p.structuredContent);
    if (s && !s.unbound && s.workspace_id && inputHadCwd) selectedWorkspace = s.workspace_id;
    inputHadCwd = false;
    if (!s || (selectedWorkspace && selectedWorkspace !== s.workspace_id)) return;
    accept(s);
    render();
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (s.bulletin === undefined && !s.unbound) void poll();
    else arm();
  };
  app.onhostcontextchanged = (ctx: Parameters<NonNullable<App['onhostcontextchanged']>>[0]): void => { applyCtx(ctx); if (connected) { readCaps(); render(); } };
  await app.connect();
  connected = true;
  readCaps();
  applyCtx(app.getHostContext());
  render();
  void poll();
})();
