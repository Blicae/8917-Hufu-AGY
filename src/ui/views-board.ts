import type { BulletinEntry, MergeGateView, MrDetail } from '../types.ts';
import {
  ACTIVE, HOLD, bulletinTodayOf, bulletinTotalOf, clean, clock, durMs, esc, execPill, hostTxt, isArchivedRow, num0, rawTitle, stLabel, sumBulletinUsage,
  type Lang, type Row, type Snap, type Translate,
} from './views.ts';

type Bulletin = BulletinEntry;
type Level = Bulletin['level'];

const fmtK = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const localTodayStartMs = (nowMs = Date.now()): number => { const d = new Date(nowMs); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };

export function visibleBulletinsOf(s: Snap, rows: Row[], showDone: boolean, nowMs = Date.now()): { allB: Bulletin[]; visibleB: Bulletin[]; hiddenFeedCount: number } {
  const allB = [...(s.bulletin ?? [])].sort((a, b) => b.seq - a.seq);
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const todayMs = localTodayStartMs(nowMs);
  const archivedTicketIds = new Set(rows.filter((r) => isArchivedRow(r, nowMs)).map((r) => r.id));
  const isArchivedBulletin = (b: Bulletin, r?: Row): boolean => {
    if (r) return archivedTicketIds.has(r.id);
    const ts = Date.parse(b.ts);
    return !Number.isFinite(ts) || ts < todayMs;
  };
  const hiddenFeedCount = allB.filter((b) => isArchivedBulletin(b, rowById.get(b.ticket_id))).length;
  const visibleB = showDone ? allB : allB.filter((b) => !isArchivedBulletin(b, rowById.get(b.ticket_id)));
  return { allB, visibleB, hiddenFeedCount };
}

export function mrPreviewHTML(r: Row, mr: MrDetail | null | undefined, filesOpen: boolean): string {
  if (!mr) return '';
  const mrBadgeCls = mr.state === 'merged' ? 'ok' : mr.state === 'closed' ? 'err' : 'accent';
  const mrStateTxt = mr.state === 'merged' ? '已合并' : mr.state === 'closed' ? '已关闭' : '开放中';
  const ciCls = mr.ci_state === 'success' ? 'ok' : mr.ci_state === 'failed' ? 'err' : (mr.ci_state === 'running' || mr.ci_state === 'pending') ? 'warn' : 'muted';
  const jobsHtml = (mr.jobs ?? []).slice(0, 6).map((j) => {
    const jc = j.status === 'success' || j.status === 'passed' ? 'ok' : j.status === 'failed' ? 'err' : j.status === 'running' ? 'warn' : 'muted';
    return `<span class="mr-job ${jc}">${esc(j.name)} · ${esc(j.status)}</span>`;
  }).join('');
  const files = mr.files ?? [];
  const filesHtml = files.slice(0, 12).map((f) => `<div class="mr-file"><span class="mr-fpath">${esc(f.path)}</span><span class="mr-fstat">${f.added ? `<em>+${esc(f.added)}</em>` : ''}${f.removed ? `<del>-${esc(f.removed)}</del>` : ''}</span></div>`).join('');
  const desc = (mr.description ?? '').trim().slice(0, 240);
  return `<div class="mr-preview">
    <div class="mr-pv-hd"><span><span class="st-pill ${mrBadgeCls}">${esc(mrStateTxt)}</span> <b>!${esc(mr.iid)}</b> ${clean(mr.title)}</span><span class="st-pill ${ciCls}">CI: ${esc(mr.ci_state || '未知')}</span></div>
    <div class="mr-pv-meta"><code>${esc(mr.source_branch)} → ${esc(mr.target_branch)}</code><span>+${num0(mr.additions)} / -${num0(mr.deletions)} · ${files.length} 个文件</span></div>
    ${desc ? `<div class="mr-pv-desc">${clean(desc)}${(mr.description ?? '').length > 240 ? '…' : ''}</div>` : ''}
    ${jobsHtml ? `<div class="mr-jobs">${jobsHtml}</div>` : ''}
    ${files.length ? `<div><button type="button" class="text-link" data-act="mr-files" data-id="${esc(r.id)}">${filesOpen ? '收起改动文件 ▴' : `展开改动文件 (${files.length}) ▸`}</button><div class="acc ${filesOpen ? 'open' : ''}"><div class="acc-in"><div class="mr-files">${filesHtml}${files.length > 12 ? `<div class="mr-more">其余 ${files.length - 12} 个文件请外跳查看</div>` : ''}</div></div></div></div>` : ''}
  </div>`;
}

export function tokenPair(inT?: number | null, outT?: number | null): string | null {
  if (inT == null && outT == null) return null;
  return `入 ${inT != null ? fmtK(inT) : '—'} / 出 ${outT != null ? fmtK(outT) : '—'}`;
}

function ledgerBoxHTML(opts: { role?: string | null; isEngine?: boolean; actionType?: string; durMs?: number | null; inT?: number | null; outT?: number | null; cacheT?: number | null; trace?: string; receipt?: string }): string {
  const tok = tokenPair(opts.inT, opts.outT);
  const isModelWithTok = !opts.isEngine && (opts.role === 'impl' || opts.role === 'review') && tok !== null;
  const cachePct = opts.inT && opts.cacheT != null && opts.inT > 0 ? `${Math.min(100, Math.round((100 * opts.cacheT) / opts.inT))}%` : '—';
  const grid = isModelWithTok
    ? `<div class="lg-cell"><span>耗时</span><b>${esc(durMs(opts.durMs))}</b></div><div class="lg-cell"><span>模型 Token</span><b>${esc(tok)}</b></div><div class="lg-cell"><span>缓存命中</span><b>${esc(cachePct)}</b></div>`
    : `<div class="lg-cell"><span>耗时</span><b>${esc(durMs(opts.durMs))}</b></div><div class="lg-cell"><span>动作</span><b class="ok">${esc(opts.actionType || '引擎动作')}</b></div>`;
  return `<div class="ledger-panel"><div class="ledger-grid ${isModelWithTok ? '' : 'two'}">${grid}</div><div class="lg-trace">${opts.trace ? `<div>溯源：<code>${esc(opts.trace)}</code></div>` : ''}${opts.receipt ? `<div class="lg-receipt">回执：${clean(opts.receipt)}</div>` : ''}</div></div>`;
}

function statePillMeta(lang: Lang, state?: string | null, label?: string | null, level?: Level): { text: string; cls: 'ok' | 'warn' | 'err' | 'accent' | 'muted' } {
  if (state === 'merged') return { text: stLabel('merged', lang), cls: 'ok' };
  if (state === 'ready_to_merge' || state === 'merging') return { text: stLabel(state, lang), cls: 'accent' };
  if (state === 'stopped') return { text: stLabel('stopped', lang), cls: 'muted' };
  if (state === 'failed') return { text: stLabel('failed', lang), cls: 'err' };
  if (state && HOLD.has(state)) return { text: stLabel(state, lang), cls: 'warn' };
  if (state && ACTIVE.has(state)) return { text: stLabel(state, lang), cls: 'accent' };
  if (level === 'err') return { text: label || stLabel('failed', lang), cls: 'err' };
  if (level === 'warn') return { text: label || (lang === 'en' ? 'Blocked' : '卡点'), cls: 'warn' };
  if (level === 'ok') return { text: label || (lang === 'en' ? 'Update' : '进展'), cls: 'accent' };
  return { text: label || (lang === 'en' ? 'Update' : '进展'), cls: 'muted' };
}

type BoardOptions = {
  lang: Lang; t: Translate; boardTicket: string | null; boardView: 'stream' | 'digest';
  boardFilter: 'all' | 'active' | 'warn' | 'done'; boardLimit: number; showDone: boolean;
  openMs: ReadonlySet<string>; openStream: ReadonlySet<number>;
  emptyDigestMsg: string; feed: ReturnType<typeof visibleBulletinsOf>;
};
function actorCls(name: string, host?: string | null): string {
  if (/主会话|工作流/.test(name)) return 'ac-host';
  if (/虎符/.test(name)) return 'ac-hufu';
  return host && host !== 'local' ? 'ac-remote' : 'ac-local';
}
function flowHTML(b: Bulletin): string {
  const from = b.actor_from || (b.role === 'impl' || b.role === 'review' ? b.executor || hostTxt(b.host) : '虎符引擎');
  const to = b.actor_to || (b.role === 'impl' || b.role === 'review' ? '主会话' : hostTxt(b.host));
  return `<span class="route-chain"><span class="actor-chip ${actorCls(from, b.host)}">${esc(from)}</span><span class="route-arr">──▶</span><span class="actor-chip ${actorCls(to, b.host)}">${esc(to)}</span></span>`;
}
export function boardHTML(s: Snap, rows: Row[], opts: BoardOptions): string {
  const { lang, t, boardTicket, boardView, boardFilter, boardLimit, showDone, openMs, openStream, emptyDigestMsg } = opts;
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const { allB, visibleB, hiddenFeedCount } = opts.feed;

  const totalUsage = sumBulletinUsage(allB);
  const today = bulletinTodayOf(s), total = bulletinTotalOf(s);
  const windowLabel = lang === 'zh' ? `今日 ${today} 条 · 当前窗口加载 ${allB.length} 条（累计 ${total} 条）`
    : `Today ${today} · ${allB.length} loaded in this window (${total} total)`;
  const subParts = [windowLabel, totalUsage.inT !== null || totalUsage.outT !== null ? `已上报外模 ${fmtK(totalUsage.totalKnown)} tok` : ''].filter(Boolean).join(' · ');

  const doneToggleBtn = !boardTicket && (hiddenFeedCount > 0 || showDone)
    ? `<button type="button" class="done-toggle ${showDone ? 'on' : ''}" data-act="toggle-done" aria-pressed="${showDone ? 'true' : 'false'}"><span class="chk-box">${showDone ? '✓' : ''}</span><span>${esc(t('showHist'))} (${hiddenFeedCount})</span></button>`
    : '';
  const switchBar = `<div class="filter-bar"><div class="seg-tabs" role="group" aria-label="战报视图"><button type="button" class="seg-tab ${boardView === 'stream' ? 'on' : ''}" data-act="bview" data-mode="stream">${esc(t('stream'))} (${visibleB.length})</button><button type="button" class="seg-tab ${boardView === 'digest' ? 'on' : ''}" data-act="bview" data-mode="digest">${esc(t('digest'))}</button></div>${boardTicket ? `<button type="button" class="wv-txt on" data-act="clear-tk">仅看 ${esc(boardTicket)} ×</button>` : doneToggleBtn}</div>`;
  const stateFilterBar = `<div class="filter-bar"><div class="seg-tabs"><button type="button" class="seg-tab ${boardFilter === 'all' ? 'on' : ''}" data-act="bfilter" data-mode="all">${esc(t('filterAll'))}</button><button type="button" class="seg-tab ${boardFilter === 'warn' ? 'on' : ''}" data-act="bfilter" data-mode="warn">${esc(t('filterWarn'))}</button><button type="button" class="seg-tab ${boardFilter === 'active' ? 'on' : ''}" data-act="bfilter" data-mode="active">${esc(t('filterActive'))}</button><button type="button" class="seg-tab ${boardFilter === 'done' ? 'on' : ''}" data-act="bfilter" data-mode="done">${esc(t('filterDone'))}</button></div></div>`;

  const matchFilter = (b: Bulletin, r?: Row): boolean => {
    if (boardTicket && b.ticket_id !== boardTicket) return false;
    const st = r?.state;
    if (boardFilter === 'warn') return b.level === 'warn' || b.level === 'err' || st === 'stopped' || st === 'failed' || (st ? HOLD.has(st) : false);
    if (boardFilter === 'active') return st ? ACTIVE.has(st) : b.level === 'info';
    if (boardFilter === 'done') return st === 'merged';
    return true;
  };

  if (boardView === 'digest') {
    const byTk = new Map<string, Bulletin[]>();
    for (const b of visibleB) {
      const r = rowById.get(b.ticket_id);
      if (!matchFilter(b, r)) continue;
      const list = byTk.get(b.ticket_id) ?? []; list.push(b); byTk.set(b.ticket_id, list);
    }
    const renderMsCard = ([tid, list]: [string, Bulletin[]]): string => {
      const latest = list[0]!, r = rowById.get(tid);
      const isOpen = openMs.has(tid);
      const sp = statePillMeta(lang, r?.state, latest.label, latest.level);
      const u = sumBulletinUsage(list);
      const msDur = list.find((x) => x.duration_ms != null)?.duration_ms ?? (r?.elapsed != null ? r.elapsed * 1000 : null);
      const hasTok = u.inT !== null || u.outT !== null;
      const hasModel = list.some((x) => x.role === 'impl' || x.role === 'review');
      const metaBits = [clock(r?.updatedAt || latest.ts), hostTxt(latest.host || r?.host), msDur != null ? `耗时 ${durMs(msDur)}` : '', hasTok ? `${fmtK(u.totalKnown)} tok` : ''].filter(Boolean).join(' · ');
      const trace = [tid, r?.iid != null ? `#${num0(r.iid)}` : '', execPill(latest.executor, latest.model_version, latest.thinking)].filter(Boolean).join(' · ');
      const ledger = ledgerBoxHTML({ role: hasModel ? 'impl' : null, isEngine: !hasModel, actionType: latest.label || '进展', durMs: msDur, inT: u.inT, outT: u.outT, cacheT: u.cacheT, trace, receipt: latest.detail || latest.text });
      return `<article class="ms-card"><button type="button" class="ms-btn" data-act="ms" data-id="${esc(tid)}" aria-expanded="${isOpen ? 'true' : 'false'}"><div class="ms-top"><span class="st-pill ${sp.cls}">${esc(sp.text)}</span>${flowHTML(latest)}<span>${esc(hostTxt(latest.host || r?.host))} · <code>${esc(tid)}</code></span></div><div class="ms-title">${clean(rawTitle(latest.title || r?.title || tid))}</div><div class="ms-meta">${esc(metaBits)}</div></button><div class="acc ${isOpen ? 'open' : ''}"><div class="acc-in"><div class="ms-body"><div class="ms-steps">${list.slice(0, 6).reverse().map((x) => `<div>${esc(clock(x.ts))} · <b>${esc(x.label || '')}</b> ${flowHTML(x)} ${clean(x.text)}</div>`).join('')}</div>${ledger}</div></div></div></article>`;
    };
    const entries = [...byTk.entries()];
    const shown = entries.slice(0, boardLimit);
    const contentHtml = `<div class="milestone-list">${shown.map(renderMsCard).join('') || `<p class="empty">${emptyDigestMsg}</p>`}</div>` + (entries.length > boardLimit ? `<button type="button" class="more-btn" data-act="bmore">加载更多 (${entries.length - boardLimit})</button>` : '');
    return `<div><h2 class="sec-title">${esc(t('waterfall'))}</h2><div class="board-sub" style="margin-top:4px">${esc(subParts || '暂无交付记录')}</div></div>${switchBar}${stateFilterBar}${contentHtml}`;
  }

  const filtered = visibleB.filter((b) => matchFilter(b, rowById.get(b.ticket_id)));
  const shownStream = filtered.slice(0, boardLimit);
  const nowDay = new Date();
  const yestDay = new Date(nowDay.getFullYear(), nowDay.getMonth(), nowDay.getDate() - 1);
  const dayKeyOf = (iso: string): string => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '未知日期';
    const md = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (d.getFullYear() === nowDay.getFullYear() && d.getMonth() === nowDay.getMonth() && d.getDate() === nowDay.getDate()) return `今天 · ${md}`;
    if (d.getFullYear() === yestDay.getFullYear() && d.getMonth() === yestDay.getMonth() && d.getDate() === yestDay.getDate()) return `昨天 · ${md}`;
    return `${d.getFullYear()}-${md}`;
  };
  let lastDay = '';
  const listHtml = shownStream.map((b) => {
    const seq = num0(b.seq), open = openStream.has(seq), isModel = b.role === 'impl' || b.role === 'review';
    const r = rowById.get(b.ticket_id);
    const sp = statePillMeta(lang, r?.state, b.label, b.level);
    const tok = tokenPair(b.input_tokens, b.output_tokens);
    const brief = [b.duration_ms != null ? `耗时 ${durMs(b.duration_ms)}` : '', tok || (b.label || '引擎动作')].filter(Boolean).join(' · ');
    const ledger = ledgerBoxHTML({ role: b.role, isEngine: !isModel, actionType: b.label, durMs: b.duration_ms, inT: b.input_tokens, outT: b.output_tokens, cacheT: b.cache_read_tokens, trace: `${b.ticket_id} · ${execPill(b.executor, b.model_version, b.thinking)}`, receipt: b.detail || b.text });
    const day = dayKeyOf(b.ts);
    const sep = day !== lastDay ? `<div class="tl-day-sep"><span>${esc(day)}</span></div>` : '';
    lastDay = day;
    const railTime = `<div class="tl-rail-time"><b>${esc(clock(b.ts))}</b>${b.duration_ms != null ? `<small>${esc(durMs(b.duration_ms))}</small>` : ''}</div>`;
    return `${sep}<article class="diary-item bulletin-card${open ? ' is-open' : ''}" data-tone="${sp.cls}">${railTime}<div class="diary-eyebrow">${flowHTML(b)}<span class="bc-meta">#${seq}</span></div><div class="diary-headline"><span class="st-pill ${sp.cls}">${esc(b.label || sp.text)}</span> ${clean(rawTitle(b.title || b.ticket_id))}</div><div class="diary-summary">${clean(b.text)}</div><div class="diary-foot"><button type="button" data-act="tl" data-seq="${seq}">${open ? '收起完整回执 ▴' : `${esc(brief)} · 展开完整回执 ▾`}</button><span class="bc-foot-acts">${r ? `<button type="button" class="plan-md-chip" data-act="pan-ticket" data-id="${esc(b.ticket_id)}" data-hover-ticket="${esc(b.ticket_id)}">⌖ 定位卡片</button>` : ''}<button type="button" data-act="ftk" data-id="${esc(b.ticket_id)}">${boardTicket === b.ticket_id ? '显示全部' : `仅看 ${esc(b.ticket_id)}`}</button></span></div><div class="acc ${open ? 'open' : ''}"><div class="acc-in">${open ? ledger : ''}</div></div></article>`;
  }).join('');
  const moreHtml = filtered.length > boardLimit ? `<button type="button" class="more-btn" data-act="bmore">加载更多 (${filtered.length - boardLimit})</button>` : '';
  return `<div><h2 class="sec-title">${esc(t('waterfall'))} · ${visibleB.length}</h2><div class="board-sub" style="margin-top:4px">${esc(subParts || '暂无流水')}</div></div>${switchBar}${stateFilterBar}<div class="diary-list timeline">${listHtml || `<p class="empty">${!showDone && hiddenFeedCount > 0 ? `${esc(t('feedFold'))} ${hiddenFeedCount} ${esc(t('feedFoldTail'))}` : esc(t('feedEmpty'))}</p>`}</div>${moreHtml}`;
}


export function gateBannerHTML(r: Row, g: MergeGateView, open: boolean, dotTone: string): string {
  const blocked = g.checks.find((k) => !k.ok);
  const msg = blocked ? `卡在「${blocked.label}」：${blocked.detail ?? g.substate}` : (g.substate || '门禁已全绿，排队自动合入');
  const rawHtml = `<div class="gate-mini">${g.checks.map((c) => `<div class="gate-item"><span>${c.ok ? '✓' : '✕'} ${esc(c.label)}</span><span class="${c.ok ? 'ok' : 'bad'}">${esc(c.detail ?? '')}</span></div>`).join('')}</div>`;
  return `<div class="gate-box"><div class="gate-banner ${esc(g.tone)}"><span class="dot ${dotTone}"></span><span>${clean(msg)}</span><button type="button" class="text-link" data-act="gate-raw" data-id="${esc(r.id)}">${open ? '收起技术门禁 ▴' : `查看 ${g.checks.length} 项门禁 ▸`}</button></div><div class="acc ${open ? 'open' : ''}"><div class="acc-in">${open ? rawHtml : ''}</div></div></div>`;
}
