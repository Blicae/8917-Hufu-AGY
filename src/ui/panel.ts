/// <reference lib="dom" />
import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import type { MergeGateView, ModelScoreDay as Day, ModelScoreItem as Model, MrDetail } from '../types.ts';
import {
  ACTIVE, HOLD, HOT, boardHTML, bulletinTodayOf, clamp, clean, contextBand, dur, durMs, elapsedHtml, esc, execPill, fmtAgo, gateBannerHTML, hostTxt,
  isArchivedRow, mark, mrPreviewHTML, num, num0, overviewHTML, policyHTML, rowsOf,
  safeHttpUrl, stLabel, todayWorkloadHTML, tokenPair, translate, visibleBulletinsOf as filterBulletins,
  type Lang, type Row, type Snap, type Ticket,
} from './views.ts';
import { createPanorama, overviewControls, panoramaHTML, streamsOf, routeTicket } from './panorama.ts';

declare const __HUFU_LOGO_URI__: string | undefined;
declare const __HUFU_VERSION__: string | undefined;
const PANEL_VERSION = typeof __HUFU_VERSION__ === 'string' && __HUFU_VERSION__ ? __HUFU_VERSION__ : '0.2.7';
type DetailDispatch = { role: string; executor: string; model_version?: string | null; thinking?: string | null; state: string; error_code?: string | null; created_at: string; finished_at?: string | null; duration_ms?: number | null; input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null; live_activity?: string | null };
type DetailBody = { ticket?: Ticket; merge_gate?: MergeGateView | null; dispatches?: DetailDispatch[]; events?: Array<{ event_type: string; summary: string; created_at: string }>; mr_detail?: MrDetail | null };
type ToolBody = { isError?: boolean; structuredContent?: unknown; content?: Array<{ type: string; text?: string }> };
let lang: Lang = (() => {
  try { const saved = window.localStorage.getItem('hufu.lang'); if (saved === 'zh' || saved === 'en') return saved; } catch {}
  return (navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en';
})();
const t = (k: string): string => translate(lang, k);
const DIMS: Array<[string, 'rel' | 'low_rev' | 'quality' | 'eff', number, string]> = [
  ['可靠度', 'rel', 35, 'dim-rel'], ['少返工', 'low_rev', 25, 'dim-rev'], ['质量分', 'quality', 25, 'dim-qual'], ['效率分', 'eff', 15, 'dim-eff'],
];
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
const asSnap = (v: unknown): Snap | null => {
  if (!isPlain(v)) return null;
  const s = v as Record<string, unknown>;
  const arrOk = (k: string) => s[k] === undefined || (Array.isArray(s[k]) && (s[k] as unknown[]).every(isPlain));
  const objOk = (k: string) => s[k] === undefined || s[k] === null || isPlain(s[k]);
  if (!['streams', 'cards', 'ready', 'flying', 'gc_queue', 'done', 'bulletin', 'scorecard', 'capabilities', 'waves', 'tracks', 'workspaces'].every(arrOk)) return null;
  if (!['plan', 'autopilot', 'release', 'policy', 'workflow', 'config_meta', 'routing', 'executors', 'telemetry', 'guard', 'busy_executors', 'host_health'].every(objOk)) return null;
  return s.unbound === true || Array.isArray(s.cards) || Array.isArray(s.flying) || Array.isArray(s.bulletin) || Array.isArray(s.scorecard) || Array.isArray(s.tracks) ? (s as Snap) : null;
};
function unpack(res: ToolBody): Snap | null {
  const direct = asSnap(res.structuredContent);
  if (direct) return direct;
  for (const b of res.content ?? []) {
    if (b.type === 'text' && b.text) { try { const s = asSnap(JSON.parse(b.text)); if (s) return s; } catch { /* next */ } }
  }
  return null;
}
const daysOf = (s: Snap): Day[] => {
  const bag = s.scorecard_by_host;
  if (bag && scoreHost !== 'all' && Array.isArray(bag[scoreHost])) return bag[scoreHost]!;
  if (bag && Array.isArray(bag.all)) return bag.all;
  return Array.isArray(s.scorecard) ? s.scorecard : [];
};
function liveDay(s: Snap): Day | undefined { const ds = daysOf(s); return ds.find((d) => d.live) ?? ds[ds.length - 1]; }
function selectedDay(s: Snap): Day | undefined { const ds = daysOf(s); return scoreKey ? (ds.find((d) => d.key === scoreKey) ?? liveDay(s)) : liveDay(s); }
function dayDelta(s: Snap, day: Day): number | null {
  if (!day.runs) return null;
  const ds = daysOf(s), i = ds.findIndex((d) => d.key === day.key);
  for (let j = i - 1; j >= 0; j -= 1) { const prev = ds[j]; if (prev && prev.runs > 0) return Math.round((day.avg - prev.avg) * 10) / 10; }
  return null;
}
function bulletinMax(s: Snap): number { return (s.bulletin ?? []).reduce((m, b) => Math.max(m, b.seq), 0); }
let canLink = false, connected = false, pending = false, again = false, refreshing = false, tab = 0;
let debtOpen = false, briefOpen = false, showRel = false, showDone = false, hostPopOpen = false, wsPopOpen = false;
let isGlobalSurface = false, selectedWorkspace: string | null = null;
let lastWorkspaceId: string | null = null;
let boardView: 'stream' | 'digest' = 'digest', boardFilter: 'all' | 'active' | 'warn' | 'done' = 'all', boardTicket: string | null = null, boardLimit = 40;
let scoreMode: 'version' | 'executor' = 'version', showLegacy = false, scoreKey: string | null = null, scoreHost = 'all', rawCfgOpen = false;
let guardPinned: boolean | null = null;
let docSeq = 0;
let docPreview: { title: string; text: string; err?: string } | null = null;
const openTasks = new Set<string>(), openGates = new Set<string>(), openMrFiles = new Set<string>(), openMs = new Set<string>(), openStream = new Set<number>(), openDims = new Set<string>();
const detailCache = new Map<string, { data?: DetailBody | null; loading?: boolean; err?: string }>();
let seenSeq = 0, booted = false, lastViewHtml = '', lastSyncIso = '', timer: ReturnType<typeof setTimeout> | undefined, last: Snap = {};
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
board.innerHTML = `<div class="hufu"><header class="hdr"><div class="brand">${brandLogoHtml}<h1>虎符</h1><span class="ver-pill" id="ver-pill">v${esc(PANEL_VERSION)}</span><span class="ap-pill" id="ap-pill" hidden></span><span class="repo" id="repo"></span></div><div class="hdr-right"><button type="button" class="host-pill" id="host-pill" data-act="host-health" hidden></button><span class="hdr-meta" id="hdr-meta">连接中</span><span class="sync-live" id="sync-live" hidden></span><span class="sync-ts" id="sync-ts"></span><button type="button" class="refresh-btn" id="refresh-btn" data-act="refresh" title="立即对账刷新" aria-label="刷新">↻</button><button type="button" class="lang-btn" id="lang-btn" data-act="lang" title="中文 / English">中</button><button type="button" class="theme-btn" id="theme-btn" data-act="theme" title="切换主题：跟随宿主/系统 / 暖白 / 暖暗"></button></div></header>
<div class="host-pop" id="ws-pop" hidden></div>
<div class="host-pop" id="host-pop" hidden></div>
<div class="conn-banner hidden" id="conn-banner"></div>
<p class="link-note" id="link-note"></p>
<nav class="tabs-bar" id="tabs" role="tablist"><button type="button" class="tab on" data-tab="0" role="tab" aria-selected="true"><span class="tab-label">总览</span></button><button type="button" class="tab" data-tab="1" role="tab" aria-selected="false"><span class="tab-label">战报</span> <span id="tl-badge" class="tab-badge"></span><span id="tl-dot" class="tab-dot hidden"></span></button><button type="button" class="tab" data-tab="2" role="tab" aria-selected="false"><span class="tab-label">评分</span> <span id="sc-num" class="tab-badge"></span></button><button type="button" class="tab" data-tab="3" role="tab" aria-selected="false"><span class="tab-label">策略</span></button></nav>
<main class="body" id="view" role="tabpanel"></main></div>`;
const need = (id: string): HTMLElement => { const n = document.getElementById(id); if (!n) throw new Error(`missing #${id}`); return n; };
const repoEl = need('repo'), verEl = need('ver-pill'), apEl = need('ap-pill'), hostPillEl = need('host-pill'), hostPopEl = need('host-pop'), wsPopEl = need('ws-pop'), metaEl = need('hdr-meta'), liveEl = need('sync-live'), syncEl = need('sync-ts'), connEl = need('conn-banner'), refreshEl = need('refresh-btn'), langBtn = need('lang-btn'), themeEl = need('theme-btn'), linkEl = need('link-note'), tabsEl = need('tabs'), viewEl = need('view'), tlBadgeEl = need('tl-badge'), dotEl = need('tl-dot'), scEl = need('sc-num');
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
  const labels = [t('navOverview'), t('navFeed'), t('navScore'), t('navPolicy')];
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
    ? (last.synced_at || lastSyncIso ? `上次同步 ${clockSec(last.synced_at || lastSyncIso)}` : '')
    : '已断开';
  syncEl.classList.toggle('disconnected', connState !== 'ok');
  if (syncEl.textContent !== syncLabel) syncEl.textContent = syncLabel;
  const verMismatch = Boolean(last.server_version && last.server_version !== PANEL_VERSION);
  const verText = verMismatch ? `v${PANEL_VERSION} ≠ v${last.server_version}` : `v${PANEL_VERSION}`;
  if (verEl.textContent !== verText) verEl.textContent = verText;
  verEl.classList.toggle('warn', verMismatch);
  const ap = last.autopilot;
  if (ap?.active && connState === 'ok') {
    apEl.hidden = false;
    apEl.title = `PID ${ap.pid} · 已合 ${ap.merged_count}/${(ap.ticket_ids ?? []).length}${ap.chain_waiting ? ` · 串审排队 ${ap.chain_waiting}` : ''}`;
    apEl.innerHTML = `<span class="dot accent"></span><span>${ap.status === 'verifying' ? '无人值守终验' : '无人值守中'}</span>`;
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
  dotEl.classList.toggle('hidden', !(booted && tab !== 1 && visibleB.some((b) => b.seq > seenSeq)));
  const live = liveDay(last);
  const scStr = live && live.runs > 0 ? num(live.avg) : '';
  if (scEl.textContent !== scStr) scEl.textContent = scStr;
}
function accept(snap: Snap): void {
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
    selectedStream = panoramaTicket = null; camera.reset();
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
function mergeExecModels(models: Model[], prevScoreByExec?: Map<string, number>): Model[] {
  const byExec = new Map<string, Model[]>();
  for (const m of models) { const k = m.executor || m.id; const list = byExec.get(k) ?? []; list.push(m); byExec.set(k, list); }
  const out: Model[] = [], r1 = (v: number) => Math.round(v * 10) / 10;
  for (const [id, list] of byExec) {
    const runs = list.reduce((s, x) => s + x.runs, 0), wt = Math.max(1, runs);
    const wAvg = (fn: (x: Model) => number) => runs ? r1(list.reduce((s, x) => s + fn(x) * x.runs, 0) / wt) : 0;
    const roles = new Set(list.map((x) => x.role));
    const role = roles.size > 1 || roles.has('编码 · 复核') ? '编码 · 复核' : list[0]!.role;
    const rework = list.reduce((s, x) => s + x.rework, 0), intercepts = list.reduce((s, x) => s + (x.intercepts ?? 0), 0), passes = list.reduce((s, x) => s + (x.passes ?? 0), 0), infra_fails = list.reduce((s, x) => s + (x.infra_fails ?? 0), 0);
    const inf = { timeout: 0, slots: 0, turns: 0, quota: 0 };
    for (const x of list) if (x.infra_breakdown) { inf.timeout += x.infra_breakdown.timeout; inf.slots += x.infra_breakdown.slots; inf.turns += x.infra_breakdown.turns; inf.quota += x.infra_breakdown.quota; }
    const vers = [...new Set(list.filter((x) => !x.legacy).map((x) => x.id))];
    const score = wAvg((x) => x.score);
    const prev = prevScoreByExec?.get(id);
    const moved = list.filter((x) => x.runs > 0 && x.delta !== 0);
    const movedRuns = moved.reduce((s, x) => s + x.runs, 0);
    const delta = prev != null && runs > 0
      ? r1(score - prev)
      : movedRuns > 0 ? r1(moved.reduce((s, x) => s + x.delta * x.runs, 0) / movedRuns) : 0;
    out.push({ id: vers.length === 1 ? `${id} (${vers[0]})` : id, executor: id, legacy: false, role, score, delta, rel: wAvg((x) => x.rel), low_rev: wAvg((x) => x.low_rev), quality: wAvg((x) => x.quality), eff: wAvg((x) => x.eff), runs, rework, intercepts, passes, avg_dur_s: wAvg((x) => x.avg_dur_s), first_pass_rate: runs ? r1(100 * (runs - rework) / runs) : 0, final_pass_rate: wAvg((x) => x.final_pass_rate ?? 0), infra_fails, infra_rate: r1(100 * infra_fails / Math.max(1, runs + infra_fails)), infra_breakdown: inf });
  }
  return out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
function prevExecScoreMap(s: Snap, day: Day | undefined): Map<string, number> | undefined {
  if (!day) return undefined;
  const ds = daysOf(s), i = ds.findIndex((d) => d.key === day.key), map = new Map<string, number>();
  for (let j = i - 1; j >= 0; j -= 1) {
    const prev = ds[j];
    if (!prev || prev.runs <= 0) continue;
    for (const m of mergeExecModels(prev.models ?? [])) { const id = m.executor || m.id; if (m.runs > 0 && !map.has(id)) map.set(id, m.score); }
  }
  return map.size ? map : undefined;
}
const topOf = (rows: Model[]): number => rows.reduce((m, x) => (num0(x.runs) > 0 && typeof x.score === 'number' && Number.isFinite(x.score) ? Math.max(m, x.score) : m), 0);
function modelRowHTML(m: Model, topScore: number, badge = ''): string {
  const open = openDims.has(m.id), runs = num0(m.runs), intercepts = num0(m.intercepts), passes = num0(m.passes);
  const fp = m.first_pass_rate ?? (runs ? Math.round((1000 * (runs - num0(m.rework))) / runs) / 10 : 0);
  const human = runs <= 0
    ? '当日仅记录基建异常，未计入模型分'
    : m.role === '独立复核'
      ? `复核 ${runs} 次，有效拦截 ${intercepts} 次、放行 ${passes} 次，均耗 ${dur(m.avg_dur_s)}`
      : `完成 ${runs} 次，一次通过率 ${num(fp)}%，均耗 ${dur(m.avg_dur_s)}`;
  const deltaNum = typeof m.delta === 'number' && Number.isFinite(m.delta) ? m.delta : 0;
  const dStr = deltaNum > 0 ? `+${num(deltaNum)}` : deltaNum < 0 ? num(deltaNum) : '';
  const inf = num0(m.infra_fails), br = m.infra_breakdown;
  const infBits = br ? [num0(br.turns) ? `轮次 ${num0(br.turns)}` : '', num0(br.timeout) ? `超时 ${num0(br.timeout)}` : '', num0(br.slots) ? `满槽 ${num0(br.slots)}` : '', num0(br.quota) ? `限流 ${num0(br.quota)}` : ''].filter(Boolean).join(' · ') : '';
  const infNote = inf > 0 ? `<div class="infra-note">基建异常 ${inf} 次 (${num(m.infra_rate ?? 0)}% · 不扣模型分)${infBits ? `：${esc(infBits)}` : ''}</div>` : '';
  const dimsHtml = DIMS.map(([lb, k, max, cls]) => {
    const val = typeof m[k] === 'number' && Number.isFinite(m[k]) ? m[k] : 0;
    return `<div class="dim-item"><div class="dim-hd"><span>${lb} (${max})</span><b>${num(val)}</b></div><div class="dim-track"><div class="dim-fill ${cls} ${val >= max && m.score === topScore ? 'top' : ''}" style="width:${Math.min(100, (val / max) * 100)}%"></div></div></div>`;
  }).join('');
  return `<article class="score-row"><div class="sc-r1"><div class="sc-left">${mark(m.executor || m.id)}<span class="sc-name">${esc(m.id)}</span><span class="sc-role">${esc(m.role)}${badge ? ` · ${esc(badge)}` : ''}</span></div><div class="sc-right"><span class="sc-num">${runs > 0 ? num(m.score) : '—'}</span>${dStr ? `<span class="sc-delta ${deltaNum >= 0 ? 'up' : 'dn'}">${esc(dStr)}</span>` : ''}</div></div><div class="sc-human">${esc(human)}</div><button type="button" class="dim-toggle" data-act="sdim" data-id="${esc(m.id)}">${open ? '收起 4 维分项 ▴' : '查看 4 维分项 ▸'}</button><div class="acc ${open ? 'open' : ''}"><div class="acc-in"><div class="dim-grid">${dimsHtml}</div>${infNote}</div></div></article>`;
}
function scoreHTML(s: Snap, rows: Row[]): string {
  const ds = daysOf(s), day = selectedDay(s);
  const rawModels = day?.models ?? [];
  const dRuns = day ? num0(day.runs) : 0;
  const lead = day && rawModels.length
    ? `${day.live ? '今日' : String(day.label ?? '')}综合评分 ${dRuns > 0 ? num(day.avg) : '—'}，样本 ${dRuns} 次，一次通过率 ${num(day.first_pass)}%。`
    : t('scoreLeadEmpty');
  const bars = ds.map((d) => {
    const on = day?.key === d.key, rCnt = num0(d.runs), h = rCnt > 0 ? Math.max(14, Math.round(clamp(d.avg))) : 8;
    const tierCls = rCnt <= 0 ? 'empty' : d.avg >= 90 ? 'tier-ok' : d.avg >= 75 ? 'tier-warn' : 'tier-err';
    return `<button type="button" class="day-btn ${on ? 'on' : ''} ${d.live ? 'live' : ''}" data-act="day" data-key="${d.live ? 'live' : esc(d.key)}"><span class="day-val ${tierCls}">${rCnt > 0 ? num(d.avg) : '—'}</span><span class="day-col"><span class="day-fill ${tierCls}" style="height:${h}%"></span></span><span class="day-lbl">${d.live ? '今日' : esc(d.label)}</span></button>`;
  }).join('');
  const delta = day ? dayDelta(s, day) : null;
  const hosts = s.scorecard_by_host
    ? [{ key: 'all', label: t('hostAll') }, { key: 'local', label: t('hostLocal') }, ...Object.keys(s.scorecard_by_host).filter((k) => k !== 'all' && k !== 'local').map((k) => ({ key: k, label: k }))]
    : [];
  const activeHost = hosts.some((h) => h.key === scoreHost) ? scoreHost : 'all';
  const hostBar = hosts.length
    ? `<div class="filter-bar"><div class="seg-tabs" role="group" aria-label="主机">${hosts.map((h) => `<button type="button" class="seg-tab ${activeHost === h.key ? 'on' : ''}" data-act="shost" data-host="${esc(h.key)}">${esc(h.label)}</button>`).join('')}</div></div>`
    : '';
  let listHtml = `<p class="empty">${esc(t('scoreEmpty'))}</p>`;
  if (day && rawModels.length) {
    if (scoreMode === 'executor') {
      const merged = mergeExecModels(rawModels, prevExecScoreMap(s, day));
      const topScore = topOf(merged);
      listHtml = merged.map((m) => modelRowHTML(m, topScore)).join('');
    } else {
      const ver = rawModels.filter((m) => !m.legacy), leg = rawModels.filter((m) => m.legacy);
      const shown = ver.length ? (showLegacy ? [...ver, ...leg] : ver) : rawModels;
      const topScore = topOf(shown);
      if (ver.length && leg.length) {
        listHtml = ver.map((m) => modelRowHTML(m, topScore)).join('')
          + `<button type="button" class="merged-toggle" data-act="legacy"><span>历史未标版本 (${leg.length} 条)</span><span>${showLegacy ? '收起' : '展开'}</span></button>`
          + (showLegacy ? leg.map((m) => modelRowHTML(m, topScore, '历史未标版本')).join('') : '');
      } else {
        listHtml = rawModels.map((m) => modelRowHTML(m, topScore, m.legacy ? '历史未标版本' : '')).join('');
      }
    }
  }
  return `${s.unbound ? '' : todayWorkloadHTML(s, rows, lang)}<p class="editorial-lead">${esc(lead)}</p>
<div><div class="bench-top"><div style="font-size:12.5px;color:var(--muted)">${day ? `${day.live ? '今日实时' : esc(day.label)} · 样本 ${dRuns} 次 · 一次通过 ${num(day.first_pass)}%` : '7 日趋势'}</div><span class="bench-avg">${day && dRuns > 0 ? num(day.avg) : '—'}${delta != null && delta !== 0 ? `<small style="font:12px var(--sans);margin-left:6px;color:${delta > 0 ? 'var(--ok)' : 'var(--err)'}">${delta > 0 ? `+${num(delta)}` : num(delta)}</small>` : ''}</span></div><div class="day-strip">${bars}</div></div>
${hostBar}<div class="filter-bar"><div class="seg-tabs" role="group" aria-label="评分分组"><button type="button" class="seg-tab ${scoreMode === 'version' ? 'on' : ''}" data-act="smode" data-mode="version">${esc(t('byVersion'))}</button><button type="button" class="seg-tab ${scoreMode === 'executor' ? 'on' : ''}" data-act="smode" data-mode="executor">${esc(t('byExec'))}</button></div><span style="font-size:12px;color:var(--subtle)">复核拦截计正绩</span></div>
<div class="score-list">${listHtml}</div>`;
}
function docPreviewHTML(): string {
  if (!docPreview) return '';
  const note = docPreview.err ? `<p class="doc-err">${esc(docPreview.err)}</p>` : '';
  return `<div class="doc-pop" role="dialog" aria-label="${esc(docPreview.title)}"><div class="doc-pop-hd"><b>${esc(docPreview.title)}</b><button type="button" data-act="doc-close">${esc(t('close'))}</button></div>${note}<pre class="doc-pre">${esc(docPreview.text)}</pre></div>`;
}
const camera = createPanorama();
let overviewMode: 'list' | 'panorama' | null = null, selectedStream: string | null = null, panoramaTicket: string | null = null, panTall = false;
const currentMode = () => overviewMode ?? (isGlobalSurface ? 'panorama' : 'list');
function overview(s: Snap, rows: Row[]): string {
  const mode = currentMode();
  if (s.unbound) {
    const wsList = s.workspaces ?? [];
    const projects = wsList.length ? `<div class="ws-grid" role="group" aria-label="已登记工作区">${workspaceButtons(wsList)}</div>` : '';
    const empty = mode === 'panorama' ? panoramaHTML({}, [], [], null, undefined, lang, panTall) : '';
    return `<div class="ov-id"><b>未绑定项目工作区</b></div><p class="editorial-lead">${projects ? '请选择要观测的项目。' : '请在当前项目会话调用一次虎符工具以绑定工作区。'}</p>${projects}${overviewControls(mode, [], null, lang, panTall)}${empty}`;
  }
  const ho = s.guard?.handoff;
  const hoFile = String(ho?.file_path ?? '').replace(/\\/g, '/');
  const hoOwner = ho?.owner && /^[0-9a-f]{6,24}$/i.test(ho.owner) && hoFile.startsWith('.hufu/handoffs/') ? ho.owner.toLowerCase() : '';
  const docButtons = `<button type="button" class="doc-pill" data-act="doc" data-doc="state">STATE.md</button><button type="button" class="doc-pill" data-act="doc" data-doc="handoff"${hoOwner ? ` data-owner="${esc(hoOwner)}"` : ''}>HANDOFF.md</button>`;
  const streams = streamsOf(s, rows);
  const streamId = streams.some((stream) => stream.id === selectedStream) ? selectedStream : null;
  const active = rows.find((r) => r.id === panoramaTicket && (streamId === null || r.streamId === streamId));
  const detail = active && openTasks.has(active.id)
    ? `<article class="grp-card pan-detail" data-task-id="${esc(active.id)}"><div class="grp-hd"><b><code class="tk-id">${esc(active.id)}</code> ${clean(active.title)}</b><button type="button" class="text-link" data-act="pan-close">${esc(t('close'))}</button></div>${taskDetailHTML(active)}</article>`
    : '';
  return overviewHTML(s, rows, {
    lang, t, showDone, guardPinned, debtOpen, briefOpen, showRel, openTasks, docButtons, streamId, taskDetailHTML,
    canLink, connLost: connState !== 'ok',
    todayLabel: lang === 'zh' ? '今日推进' : 'Moved today',
    controls: overviewControls(mode, streams, streamId, lang, panTall),
    panorama: mode === 'panorama' ? panoramaHTML(s, rows, streams, streamId, active?.id, lang, panTall) + detail : null,
  });
}
function viewHTML(rows: Row[]): string {
  let body: string;
  if (tab === 1) {
    const feed = visibleBulletinsOf(last, rows);
    const emptyDigestMsg = !showDone && feed.hiddenFeedCount > 0
      ? `${esc(t('feedFold'))} ${feed.hiddenFeedCount} ${esc(t('feedFoldTail'))}`
      : esc(t('digestEmpty'));
    body = boardHTML(last, rows, { lang, t, showDone, boardView, boardFilter, boardTicket, boardLimit, openMs, openStream, feed, emptyDigestMsg });
  } else body = tab === 2 ? scoreHTML(last, rows) : tab === 3 ? policyHTML(last, rawCfgOpen, t) : overview(last, rows);
  return body + docPreviewHTML();
}
function captureFocus(): (() => void) | null {
  const ae = document.activeElement;
  if (!(ae instanceof HTMLElement) || !viewEl.contains(ae)) return null;
  if (ae.id) { const id = ae.id; return () => { const n = document.getElementById(id); if (n instanceof HTMLElement && viewEl.contains(n)) n.focus({ preventScroll: true }); }; }
  const attrs = (['data-act', 'data-id', 'data-wave', 'data-key', 'data-ticket', 'data-tab', 'data-mode', 'data-stream', 'data-ws'] as const)
    .map((k) => [k, ae.getAttribute(k)] as const).filter((pair): pair is readonly [typeof pair[0], string] => pair[1] !== null);
  if (!attrs.length) return null;
  const sel = ae.tagName.toLowerCase() + attrs.map(([k, v]) => `[${k}="${CSS.escape(v)}"]`).join('');
  return () => { viewEl.querySelector<HTMLElement>(sel)?.focus({ preventScroll: true }); };
}
const stripElapsed = (html: string): string => html.replace(/<span class="tick-elapsed" data-elapsed="\d+">[^<]*<\/span>/g, '<span class="tick-elapsed"></span>');
function render(): void {
  if (connected) readCaps();
  board.classList.toggle('panorama-wide', isGlobalSurface && tab === 0 && currentMode() === 'panorama');
  if (booted && tab === 1) seenSeq = Math.max(seenSeq, bulletinMax(last));
  const rows = rowsOf(last);
  syncChrome(rows);
  const nextHtml = viewHTML(rows);
  if (stripElapsed(nextHtml) !== stripElapsed(lastViewHtml)) {
    const restoreFocus = captureFocus();
    lastViewHtml = nextHtml; viewEl.innerHTML = nextHtml;
    camera.mount(viewEl.querySelector<HTMLElement>('.pan-viewport')); restoreFocus?.();
  }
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
  if (!viewEl.querySelector('.tick-elapsed') || document.hidden || connState !== 'ok') { stopTick(); return; }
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
          workspaces: snap.workspaces?.map((w) => ({ ...w, current: false })),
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
board.addEventListener('click', (ev: MouseEvent): void => {
  const t = ev.target;
  if (!(t instanceof Element)) return;
  const btn = t.closest('[data-act], .tab');
  if (!(btn instanceof HTMLElement) || !board.contains(btn)) return;
  if (btn.classList.contains('tab')) {
    const idx = Number(btn.dataset.tab);
    if (Number.isInteger(idx) && idx >= 0 && idx <= 3 && idx !== tab) { tab = idx; render(); }
    return;
  }
  const act = btn.dataset.act ?? '';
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
  if (act === 'guard-toggle') {
    const guard = last.guard ?? {};
    const ctxTok = typeof guard.context_tokens === 'number' && guard.context_tokens > 0 ? guard.context_tokens : null;
    const openNow = guardPinned === null ? contextBand(guard, num0(guard.compactions), ctxTok).level === 'critical' : guardPinned;
    guardPinned = !openNow;
    render();
    return;
  }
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
  if (act === 'ov-mode') { overviewMode = btn.dataset.mode === 'panorama' ? 'panorama' : 'list'; render(); return; }
  if (act === 'ov-stream') {
    selectedStream = btn.dataset.stream ?? null;
    if (currentMode() === 'panorama') {
      const r = selectedStream === null ? undefined : routeTicket(rowsOf(last), selectedStream);
      panoramaTicket = r?.id ?? null;
      if (r) openTasks.add(r.id);
      if (r && !detailCache.get(r.id)?.data && !detailCache.get(r.id)?.loading) void loadDetail(r.id);
      else render();
    } else render();
    if (selectedStream === null) camera.fit(true);
    else camera.center('.pan-lane');
    return;
  }
  if (act === 'pan-fit') { camera.fit(true); return; }
  if (act === 'pan-tall') { panTall = !panTall; render(); return; }
  if (act === 'pan-close' && panoramaTicket) {
    openTasks.delete(panoramaTicket); panoramaTicket = null; render(); return;
  }
  if (act === 'pan-ticket' || (act === 'focus-task' && currentMode() === 'panorama')) {
    const id = btn.dataset.id ?? '';
    const r = rowsOf(last).find((row) => row.id === id);
    if (!r) return;
    if (selectedStream !== null && r.streamId !== selectedStream) selectedStream = r.streamId;
    panoramaTicket = id; openTasks.add(id);
    if (!detailCache.get(id)?.data && !detailCache.get(id)?.loading) void loadDetail(id);
    else render();
    camera.center(`[data-act="pan-ticket"][data-id="${CSS.escape(id)}"]`);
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
  if (act === 'detail') {
    const id = btn.dataset.id ?? '';
    if (!id) return;
    if (openTasks.has(id)) { openTasks.delete(id); render(); }
    else { openTasks.add(id); void loadDetail(id); }
    return;
  }
  if (act === 'jump-feed') { tab = 1; boardView = 'stream'; boardFilter = 'all'; boardTicket = null; boardLimit = 40; render(); return; }
  if (act === 'jump-ticket') {
    const id = btn.dataset.id ?? '';
    const targetRow = id ? rowsOf(last).find((r) => r.id === id) : undefined;
    if (targetRow && isArchivedRow(targetRow)) showDone = true;
    tab = 1; boardView = 'stream'; boardFilter = 'all'; boardTicket = id || null; boardLimit = 40;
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
