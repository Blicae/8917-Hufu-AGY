/// <reference lib="dom" />
import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import type { MergeGateView, MrDetail } from '../types.ts';
import {
  ACTIVE, HOLD, HOT, boardHTML, bulletinTodayOf, canvasRows, clean, contextBand, dur, durMs, elapsedHtml, esc, execPill, fmtAgo, gateBannerHTML, hostTxt,
  historyTicketCount, isArchivedRow, mrPreviewHTML, num, num0, overviewHTML, progressRows, rowsOf, scopeRows,
  safeHttpUrl, stLabel, tokenPair, translate, uiTerms, visibleBulletinsOf as filterBulletins,
  type Lang, type Row, type Snap, type Ticket,
} from './views.ts';
import { createPanorama, overviewControls, panoramaHTML, streamsOf } from './panorama.ts';
import { guardDockHTML, planHTML, policyHTML, routeStagesHTML, runtimeHTML, scoreHTML } from './views-tabs.ts';
import { copyLaunchCommand, createWizardState, launchCommand, reduceWizard, wizardHTML } from './wizard.ts';

declare const __HUFU_LOGO_URI__: string | undefined;
declare const __HUFU_VERSION__: string | undefined;
const PANEL_VERSION = typeof __HUFU_VERSION__ === 'string' && __HUFU_VERSION__ ? __HUFU_VERSION__ : '0.2.7';
type DetailDispatch = { role: string; executor: string; model_version?: string | null; thinking?: string | null; state: string; error_code?: string | null; created_at: string; finished_at?: string | null; duration_ms?: number | null; input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null; live_activity?: string | null };
type DetailBody = { ticket?: Ticket; merge_gate?: MergeGateView | null; dispatches?: DetailDispatch[]; events?: Array<{ event_type: string; summary: string; created_at: string }>; mr_detail?: MrDetail | null };
type ToolBody = { isError?: boolean; structuredContent?: unknown; content?: Array<{ type: string; text?: string }> };
type PanelSnap = Snap & { mcp_drift?: { stale: boolean; running_version: string; disk_version: string | null; mtime_changed: boolean } };
let lang: Lang = (() => {
  try { const saved = window.localStorage.getItem('hufu.lang'); if (saved === 'zh' || saved === 'en') return saved; } catch {}
  return (navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en';
})();
const t = (k: string): string => translate(lang, k);
const mount = document.getElementById('app');
if (!mount) throw new Error('missing #app');
const board: HTMLElement = mount;
function clockSec(ts?: string | null): string {
  const ms = ts ? Date.parse(ts) : Date.now();
  if (!Number.isFinite(ms)) return '--:--:--';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}
const isPlain = (x: unknown): boolean => Boolean(x && typeof x === 'object' && !Array.isArray(x));
const asSnap = (v: unknown): PanelSnap | null => {
  if (!isPlain(v)) return null;
  const s = v as Record<string, unknown>;
  const arrOk = (k: string) => s[k] === undefined || (Array.isArray(s[k]) && (s[k] as unknown[]).every(isPlain));
  const objOk = (k: string) => s[k] === undefined || s[k] === null || isPlain(s[k]);
  if (!['streams', 'cards', 'ready', 'flying', 'gc_queue', 'done', 'bulletin', 'scorecard', 'capabilities', 'waves', 'tracks', 'workspaces'].every(arrOk)) return null;
  if (!['plan', 'autopilot', 'release', 'policy', 'workflow', 'config_meta', 'routing', 'executors', 'telemetry', 'guard', 'busy_executors', 'host_health'].every(objOk)) return null;
  return s.unbound === true || Array.isArray(s.cards) || Array.isArray(s.flying) || Array.isArray(s.bulletin) || Array.isArray(s.scorecard) || Array.isArray(s.tracks) ? (s as PanelSnap) : null;
};
function unpack(res: ToolBody): PanelSnap | null {
  const direct = asSnap(res.structuredContent);
  if (direct) return direct;
  for (const b of res.content ?? []) {
    if (b.type === 'text' && b.text) { try { const s = asSnap(JSON.parse(b.text)); if (s) return s; } catch { /* next */ } }
  }
  return null;
}
function bulletinMax(s: Snap): number { return (s.bulletin ?? []).reduce((m, b) => Math.max(m, b.seq), 0); }
let canLink = false, connected = false, pending = false, again = false, refreshing = false, tab = 0;
let debtOpen = false, briefOpen = false, showRel = false, showDone = false, hostPopOpen = false, wsPopOpen = false;
let isGlobalSurface = false, selectedWorkspace: string | null = null;
let lastWorkspaceId: string | null = null;
let boardView: 'stream' | 'digest' = 'stream', boardFilter: 'all' | 'active' | 'warn' | 'done' = 'all', boardTicket: string | null = null, boardLimit = 40;
let scoreMode: 'version' | 'executor' = 'version', showLegacy = false, scoreKey: string | null = null, scoreHost = 'all', rawCfgOpen = false;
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
board.innerHTML = `<div class="hufu"><header class="hdr"><div class="brand">${brandLogoHtml}<h1>虎符</h1><span class="ver-pill" id="ver-pill">v${esc(PANEL_VERSION)}</span><span class="ap-pill" id="ap-pill" hidden></span><span class="repo" id="repo"></span></div><div class="hdr-right"><button type="button" class="launch-btn" data-act="wizard-open">30 秒发车</button><button type="button" class="surface-btn" id="surface-btn" data-act="surface-toggle">切屏</button><button type="button" class="host-pill" id="host-pill" data-act="host-health" hidden></button><span class="hdr-meta" id="hdr-meta">连接中</span><span class="sync-clock-bar"><span id="now-clock">现在 --:--:--</span><span class="sync-live" id="sync-live" hidden></span><span class="sync-ts" id="sync-ts">上次刷新 --:--:--</span><button type="button" class="refresh-btn" id="refresh-btn" data-act="refresh" title="立即对账刷新" aria-label="刷新">↻</button></span><button type="button" class="lang-btn" id="lang-btn" data-act="lang" title="中文 / English">中</button><button type="button" class="theme-btn" id="theme-btn" data-act="theme" title="切换主题：跟随宿主/系统 / 暖白 / 暖暗"></button></div></header>
<div class="host-pop" id="ws-pop" hidden></div><div class="host-pop" id="host-pop" hidden></div>
<div class="conn-banner hidden" id="conn-banner"></div><p class="link-note" id="link-note"></p><div class="guard-dock" id="guard-dock"></div>
<div class="workspace-shell" id="workspace-shell"><section class="canvas-pane" id="canvas-pane" aria-label="路线与波次矩阵" hidden></section><aside class="side-drawer" id="side-drawer"><nav class="tabs-bar" id="tabs" role="tablist"><button type="button" class="tab on" data-tab="0" role="tab" aria-selected="true"><span class="tab-label">总览</span></button><button type="button" class="tab" data-tab="1" role="tab" aria-selected="false"><span class="tab-label">计划书</span></button><button type="button" class="tab" data-tab="2" role="tab" aria-selected="false"><span class="tab-label">战报</span> <span id="tl-badge" class="tab-badge"></span><span id="tl-dot" class="tab-dot hidden"></span></button><button type="button" class="tab" data-tab="3" role="tab" aria-selected="false"><span class="tab-label">评分</span> <span id="sc-num" class="tab-badge"></span></button><button type="button" class="tab" data-tab="4" role="tab" aria-selected="false"><span class="tab-label">策略</span></button></nav><main class="body" id="view" role="tabpanel"></main></aside><button type="button" class="drawer-ear" id="drawer-ear" data-act="drawer-toggle" hidden>收起侧栏</button></div><div id="wizard-root"></div><div id="doc-root"></div></div>`;
const need = (id: string): HTMLElement => { const n = document.getElementById(id); if (!n) throw new Error(`missing #${id}`); return n; };
const repoEl = need('repo'), verEl = need('ver-pill'), apEl = need('ap-pill'), hostPillEl = need('host-pill'), hostPopEl = need('host-pop'), wsPopEl = need('ws-pop'), metaEl = need('hdr-meta'), liveEl = need('sync-live'), syncEl = need('sync-ts'), nowEl = need('now-clock'), connEl = need('conn-banner'), refreshEl = need('refresh-btn'), langBtn = need('lang-btn'), themeEl = need('theme-btn'), linkEl = need('link-note'), tabsEl = need('tabs'), viewEl = need('view'), tlBadgeEl = need('tl-badge'), dotEl = need('tl-dot'), scEl = need('sc-num');
const surfaceBtn = need('surface-btn'), guardDockEl = need('guard-dock'), canvasEl = need('canvas-pane'), sideDrawerEl = need('side-drawer'), drawerEarEl = need('drawer-ear'), wizardRootEl = need('wizard-root'), docRootEl = need('doc-root');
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
function workspaceButtons(list: NonNullable<Snap['workspaces']>): string {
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
function syncChrome(rows: Row[]): void {
  const repo = [last.repo || '当前仓库', last.target_branch].filter(Boolean).join(' · ');
  const wsList = last.workspaces ?? [];
  const showWsSwitcher = wsList.length > 1 || (Boolean(last.unbound) && wsList.length > 0);
  if (showWsSwitcher) {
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
  const ap = last.autopilot;
  if (ap?.active && connState === 'ok') {
    apEl.hidden = false;
    apEl.title = `PID ${ap.pid} · 已合 ${ap.merged_count}/${(ap.ticket_ids ?? []).length}${ap.chain_waiting ? ` · 串审排队 ${ap.chain_waiting}` : ''}`;
    const term = uiTerms(last).autopilot;
    apEl.innerHTML = `<span class="dot accent"></span><span>${ap.status === 'verifying' ? `${esc(term)}终验` : `${esc(term)}中`}</span>`;
  } else {
    apEl.hidden = true;
    apEl.textContent = '';
  }
  const hotNow = rows.some((r) => HOT.has(r.state)) || Boolean(ap?.active);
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
    boardTicket = null; scoreKey = null; hostPopOpen = false; seenSeq = bulletinMax(snap);
    docPreview = null;
    wizard = createWizardState();
    selectedStream = panoramaTicket = progressTicket = null;
    docSeq += 1;
  }
  if (first && !isPartial) { seenSeq = bulletinMax(snap); booted = true; }
}
function taskDetailHTML(r: Row): string {
  const cache = detailCache.get(r.id);
  const det = cache?.data;
  const disps = det?.dispatches ?? [];
  const latest = disps[0];
  const liveAct = r.liveActivity || det?.ticket?.live_activity || latest?.live_activity;
  const actionLine = liveAct ? `当前动作：${clean(liveAct)}` : r.events ? `最近状态：${clean(r.events)}` : esc(stLabel(r.state, lang));
  const gate = r.state === 'ready_to_merge' ? (det?.merge_gate ?? r.gate ?? null) : null;
  const dotTone = gate?.tone === 'err' ? 'err' : gate?.tone === 'warn' ? 'warn' : r.state === 'merged' ? 'ok' : r.state === 'ready_to_merge' ? 'ready' : 'accent';
  const url = safeHttpUrl(det?.mr_detail?.web_url ?? det?.ticket?.mr_url ?? r.mr);
  const extBtn = canLink && url ? `<button type="button" class="text-link" data-act="link" data-url="${esc(url)}">${url.includes('/pull/') ? 'GitHub ↗' : '外部打开 ↗'}</button>` : '';
  const dispNote = disps.length ? disps.slice(0, 2).map((d) => {
    const t = tokenPair(d.input_tokens, d.output_tokens);
    return `${d.role === 'review' ? '复核' : '编码'} ${execPill(d.executor, d.model_version, d.thinking)} · ${d.duration_ms != null ? durMs(d.duration_ms) : d.state}${t ? ` · ${t}` : ''}`;
  }).join('；') : '';
  const ageTag = r.updatedAt ? fmtAgo(Math.max(0, Math.floor((Date.now() - Date.parse(r.updatedAt)) / 1000))) : '';
  const diagHint = r.state === 'failed' || r.state === 'ready_to_merge' || HOLD.has(r.state)
    ? `<div style="font-size:11.5px;color:var(--warn)">诊断建议：目标分支 ${esc(r.target || 'main')} 如有整合合入/变基，可在主对话执行 <code>hufu_reconcile</code> 对账</div>`
    : '';
  return `<div class="task-detail"><div>${actionLine}${cache?.loading && !det ? '（拉取详情…）' : ''}</div>${diagHint}<div class="tech-line"><span>票号 <b>${esc(r.id)}</b></span><span>宿主机 <b>${esc(hostTxt(r.host))}</b></span><span>执行器 <b>${esc(execPill(r.executor, r.mv, r.th))}</b></span><span>耗时 <b>${elapsedHtml(r.elapsed, HOT.has(r.state))}</b></span>${ageTag && ageTag !== '—' ? `<span>更新 <b>${esc(ageTag)}</b></span>` : ''}${r.iid != null ? `<span>关联 <b>#${esc(r.iid)}</b></span>` : ''}</div>${dispNote ? `<div style="font-size:12px;color:var(--muted)">轮次账本：${esc(dispNote)}</div>` : ''}${det?.mr_detail ? mrPreviewHTML(r, det.mr_detail, openMrFiles.has(r.id)) : ''}${gate ? gateBannerHTML(r, gate, openGates.has(r.id), dotTone) : ''}<div class="detail-foot"><span style="font-size:11.5px;color:var(--subtle)">分支 ${esc(r.branch || '—')}</span><span style="display:inline-flex;gap:10px">${extBtn}<button type="button" class="text-link" data-act="jump-ticket" data-id="${esc(r.id)}">查看流水 ↗</button></span></div></div>`;
}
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
  return `${overviewControls(streams, streamId, lang, showHistory, historyTicketCount(s))}${panoramaHTML(s, scoped, streams, streamId, expandedCards, lang, showHistory, { expanded: expandedCards, flashId: flashTicketId, detailOf: (row) => taskDetailHTML(row) })}`;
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
  return overviewHTML(s, rows, {
    lang, t, showDone, guardPinned, debtOpen, briefOpen, showRel, openTasks, docButtons: stateDocButtons(s), streamId, taskDetailHTML,
    canLink, connLost: connState !== 'ok', todayLabel: lang === 'zh' ? '今日推进' : 'Moved today', workloadOpen, parkedOpen,
    controls: wide ? '' : overviewControls(streams, streamId, lang, showHistory, historyTicketCount(s)), panorama: null,
    selectedDetail: active ? panoramaDetailHTML(active) : '',
    runtime: runtimeHTML(s, progressRows(s, showHistory), { lang, openTasks, taskDetailHTML, streamId, showHistory, progressTicket, wide }),
    routes: routeStagesHTML(scoped, streamId, s.plan?.streams),
  });
}
function viewHTML(rows: Row[]): string {
  let body: string;
  if (tab === 2) {
    const feed = visibleBulletinsOf(last, rows);
    const emptyDigestMsg = !showDone && feed.hiddenFeedCount > 0 ? `${esc(t('feedFold'))} ${feed.hiddenFeedCount} ${esc(t('feedFoldTail'))}` : esc(t('digestEmpty'));
    body = boardHTML(last, rows, { lang, t, showDone, boardView, boardFilter, boardTicket, boardLimit, openMs, openStream, feed, emptyDigestMsg });
  } else if (tab === 1) body = planHTML(last, rowsOf(last, true), closedPlanWaves);
  else if (tab === 3) body = scoreHTML(last, rows, { lang, t, scoreMode, showLegacy, scoreKey, scoreHost, openDims });
  else if (tab === 4) body = policyHTML(last, rawCfgOpen, t, showDrafts);
  else body = overview(last, rows);
  return body;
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
function replaceScrollContent(root: HTMLElement, html: string): void {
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
        pollFails = 0; connState = 'ok'; render();
      } else { pollFails += 1; if (pollFails >= 2) connState = 'lost'; }
    }
  } catch { pollFails += 1; if (pollFails >= 2) connState = 'lost'; }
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
  if (hostPopOpen || wsPopOpen) { hostPopOpen = false; wsPopOpen = false; return true; }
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
  const el = e.target instanceof Element ? e.target.closest<HTMLElement>('.war-tile[data-card-id], [data-hover-ticket], [data-hover-stream]') : null;
  if (!el) return;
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
  if (act === 'surface-toggle') { surfacePreference = wideSurface() ? 'narrow' : 'wide'; drawerOpen = true; render(); return; }
  if (act === 'drawer-toggle') { drawerOpen = !drawerOpen; render(); return; }
  if (act === 'wizard-copy') {
    const command = launchCommand(last, wizard);
    if (!command) { wizard.notice = '请先选择当前快照中的编排模板'; render(); return; }
    wizard.notice = '正在复制…'; render();
    void copyLaunchCommand(command).then((notice) => { wizard.notice = notice; render(); });
    return;
  }
  if (act.startsWith('wizard-') || act === 'plan-preview' || act === 'plan-close' || act === 'plan-zoom') {
    wizard = reduceWizard(wizard, act, btn.dataset.id ?? '', last, rowsOf(last)); render(); return;
  }
  if (act === 'plan-wave-toggle') {
    const w = btn.dataset.wave ?? '';
    if (w) { if (closedPlanWaves.has(w)) closedPlanWaves.delete(w); else closedPlanWaves.add(w); render(); }
    return;
  }
  if (act === 'plan-waves-all') {
    closedPlanWaves.clear();
    if (btn.dataset.id === 'collapse') for (const w of Object.keys(last.plan?.wave_slots ?? {})) closedPlanWaves.add(w);
    render(); return;
  }
  if (act === 'doc-zoom') {
    const d = Number(btn.dataset.id);
    docScale = btn.dataset.id === 'reset' ? 100 : Math.max(75, Math.min(160, docScale + (Number.isFinite(d) ? d : 0)));
    render(); return;
  }
  if (act === 'theme') {
    themePref = themePref === 'auto' ? 'light' : themePref === 'light' ? 'dark' : 'auto';
    try { window.localStorage.setItem('hufu.theme', themePref); } catch {}
    applyTheme();
    return;
  }
  if (act === 'lang') {
    lang = lang === 'zh' ? 'en' : 'zh';
    try { window.localStorage.setItem('hufu.lang', lang); } catch {}
    applyLang();
    render();
    return;
  }
  if (act === 'guard-toggle') { guardPinned = !guardIsOpen(); render(); return; }
  if (act === 'doc') { void openDoc(btn.dataset.doc ?? '', btn.dataset.owner); return; }
  if (act === 'doc-close') { docPreview = null; docSeq += 1; render(); return; }
  if (act === 'refresh' || act === 'reconnect') { void poll(true); return; }
  if (act === 'host-health') { hostPopOpen = !hostPopOpen; wsPopOpen = false; syncChrome(rowsOf(last)); return; }
  if (act === 'ws-toggle') { wsPopOpen = !wsPopOpen; hostPopOpen = false; syncChrome(rowsOf(last)); return; }
  if (act === 'ws-pick') {
    const id = btn.dataset.ws ?? '';
    wsPopOpen = false;
    if (id) {
      if (id !== selectedWorkspace) { docPreview = null; docSeq += 1; }
      selectedWorkspace = id;
      void poll(true);
    } else syncChrome(rowsOf(last));
    return;
  }
  if (act === 'link') { const url = btn.dataset.url; if (canLink && url) void openMr(url); return; }
  if (act === 'ov-stream') {
    selectedStream = btn.dataset.stream ?? null;
    panoramaTicket = null;
    panCtrl.reset();
    render();
    return;
  }
  if (act === 'pan-history') { showHistory = !showHistory; if (!showHistory) progressTicket = null; panCtrl.reset(); render(); return; }
  if (act === 'pan-fit') { panCtrl.fit(true); return; }
  if (act === 'pan-focus-active') { panCtrl.focusActiveWave(); return; }
  if (act === 'pan-zoom-in') { panCtrl.zoom(1.18); return; }
  if (act === 'pan-zoom-out') { panCtrl.zoom(1 / 1.18); return; }
  if (act === 'pan-zoom-100') { panCtrl.reset100(); return; }
  if (act === 'workload') { workloadOpen = !workloadOpen; render(); return; }
  if (act === 'parked') { parkedOpen = !parkedOpen; render(); return; }
  if (act === 'draft-caps') { showDrafts = !showDrafts; render(); return; }
  if (act === 'pan-close' && panoramaTicket) {
    panoramaTicket = null; render(); return;
  }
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
  if (act === 'debt') { debtOpen = !debtOpen; render(); return; }
  if (act === 'brief') { briefOpen = !briefOpen; render(); return; }
  if (act === 'rel') { showRel = !showRel; render(); return; }
  if (act === 'rawcfg') { rawCfgOpen = !rawCfgOpen; render(); return; }
  if (act === 'legacy') { showLegacy = !showLegacy; render(); return; }
  if (act === 'toggle-done') { showDone = !showDone; render(); return; }
  if (act === 'gate-raw') { const id = btn.dataset.id ?? ''; if (id) { if (openGates.has(id)) openGates.delete(id); else openGates.add(id); render(); } return; }
  if (act === 'mr-files') { const id = btn.dataset.id ?? ''; if (id) { if (openMrFiles.has(id)) openMrFiles.delete(id); else openMrFiles.add(id); render(); } return; }
  if (act === 'bmore') { boardLimit += 40; render(); return; }
  if (act === 'focus-task') {
    const id = btn.dataset.id ?? '';
    if (!id) return;
    const targetRow = rowsOf(last).find((r) => r.id === id);
    if (targetRow) {
      if (isArchivedRow(targetRow)) showDone = true;
      if (selectedStream !== null) selectedStream = targetRow.streamId;
    }
    openTasks.add(id);
    void loadDetail(id);
    const escSel = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
    const target = viewEl.querySelector(`[data-task-id="${escSel}"]`);
    if (target instanceof HTMLElement) target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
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
  if (act === 'detail') {
    const id = btn.dataset.id ?? '';
    if (!id) return;
    if (openTasks.has(id)) { openTasks.delete(id); render(); }
    else { openTasks.add(id); void loadDetail(id); }
    return;
  }
  if (act === 'jump-feed') { tab = 2; boardView = 'stream'; boardFilter = 'all'; boardTicket = null; boardLimit = 40; render(); return; }
  if (act === 'jump-ticket') {
    const id = btn.dataset.id ?? '';
    const targetRow = id ? rowsOf(last, true).find((r) => r.id === id) : undefined;
    if (targetRow && isArchivedRow(targetRow)) showDone = true;
    tab = 2; boardView = 'stream'; boardFilter = 'all'; boardTicket = id || null; boardLimit = 40;
    if (id) openMs.add(id);
    render();
    return;
  }
  if (act === 'bview') { boardView = btn.dataset.mode === 'digest' ? 'digest' : 'stream'; boardLimit = 40; render(); return; }
  if (act === 'bfilter') { boardFilter = btn.dataset.mode === 'warn' || btn.dataset.mode === 'active' || btn.dataset.mode === 'done' ? btn.dataset.mode : 'all'; boardLimit = 40; render(); return; }
  if (act === 'clear-tk') { boardTicket = null; render(); return; }
  if (act === 'ftk') { const id = btn.dataset.id ?? ''; boardTicket = boardTicket === id ? null : id; render(); return; }
  if (act === 'ms') { const id = btn.dataset.id ?? ''; if (openMs.has(id)) openMs.delete(id); else openMs.add(id); render(); return; }
  if (act === 'tl') { const seq = Number(btn.dataset.seq); if (openStream.has(seq)) openStream.delete(seq); else openStream.add(seq); render(); return; }
  if (act === 'day') { scoreKey = !btn.dataset.key || btn.dataset.key === 'live' ? null : btn.dataset.key; render(); return; }
  if (act === 'smode') { scoreMode = btn.dataset.mode === 'executor' ? 'executor' : 'version'; render(); return; }
  if (act === 'shost') { scoreHost = btn.dataset.host || 'all'; scoreKey = null; render(); return; }
  if (act === 'sdim') { const id = btn.dataset.id ?? ''; if (openDims.has(id)) openDims.delete(id); else openDims.add(id); render(); return; }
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
