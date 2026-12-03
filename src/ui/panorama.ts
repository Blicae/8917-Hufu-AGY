import { ACTIVE, HOLD, HOT, clamp, clean, esc, num0, planMemberIds, rawTitle, stLabel, type Lang, type Row, type Snap, type Stream } from './views.ts';

export function streamsOf(s: Snap, rows: Row[]): Stream[] {
  const streams = new Map<string, Stream>();
  for (const source of [s.plan?.streams, s.streams]) {
    for (const stream of Array.isArray(source) ? source : []) {
      if (typeof stream?.id === 'string' && stream.id) streams.set(stream.id, { ...streams.get(stream.id), ...stream });
    }
  }
  const counts = new Map<string, { total: number; merged: number; active: number }>();
  for (const r of rows) {
    const count = counts.get(r.streamId) ?? { total: 0, merged: 0, active: 0 };
    count.total++;
    if (r.state === 'merged') count.merged++;
    if (ACTIVE.has(r.state)) count.active++;
    counts.set(r.streamId, count);
    if (!streams.has(r.streamId)) streams.set(r.streamId, { id: r.streamId, label: r.streamId === 'default' ? '主干路线' : r.streamId });
  }
  return [...streams.values()].map((s) => {
    const c = counts.get(s.id);
    return { ...s, label: s.label || (s.id === 'default' ? '主干路线' : s.id),
      total: num0(s.total, c?.total), merged: num0(s.merged, c?.merged), active: num0(s.active, c?.active) };
  });
}

export function overviewControls(streams: Stream[], selected: string | null, lang: Lang, showHistory = false, historyN = 0): string {
  const route = (label: string, id: string | null) => `<button type="button" class="ov-chip route-capsule" data-act="ov-stream"${id === null ? '' : ` data-stream="${esc(id)}"`} aria-pressed="${selected === id}">${esc(label)}</button>`;
  const historyLabel = showHistory ? (lang === 'zh' ? '仅当前计划' : 'Current plan only') : (lang === 'zh' ? `历史 (+${historyN})` : `History (+${historyN})`);
  const history = historyN > 0 || showHistory ? `<button type="button" class="ov-chip" data-act="pan-history" aria-pressed="${showHistory}">${esc(historyLabel)}</button>` : '';
  return `<div class="ov-controls"><div class="ov-routes" role="group" aria-label="${lang === 'zh' ? '筛选路线' : 'Filter streams'}">${route(lang === 'zh' ? '全部路线' : 'All streams', null)}${streams.map((s) => route(`${s.label} ${s.merged ?? 0}/${s.total ?? 0}`, s.id)).join('')}</div>${history}</div>`;
}

function ticketCard(r: Row, lang: Lang, selectedId?: string): string {
  const tone = HOLD.has(r.state) || r.state === 'failed' || r.blockedBy.length ? 'alert'
    : r.state === 'merged' ? 'done' : r.state === 'reviewing' ? 'review' : HOT.has(r.state) ? 'live' : 'idle';
  const title = rawTitle(r.title);
  const executor = r.executor ? `<span class="pan-exec" title="${esc(r.executor)}">${esc(r.executor)}</span>` : '';
  const blocked = r.blockedBy.length ? (lang === 'zh' ? ' · 上游阻塞' : ' · Blocked') : '';
  return `<button type="button" class="pan-node ${tone}" data-act="pan-ticket" data-id="${esc(r.id)}" aria-expanded="${r.id === selectedId}" aria-controls="pan-ticket-detail" title="${esc(title)}"><span class="pan-node-top"><code class="tk-id">${esc(r.id)}</code>${executor}</span><strong>${clean(title)}</strong><span class="pan-status">${esc(stLabel(r.state, lang) + blocked)}</span></button>`;
}

export function panoramaHTML(s: Snap, rows: Row[], streams: Stream[], streamId: string | null, selectedId: string | undefined, lang: Lang, showHistory = false): string {
  const members = showHistory ? null : planMemberIds(s);
  const lanes = new Map<string, Map<number, Row[]>>();
  const waves = new Set<number>();
  for (const row of rows) {
    if ((members && !members.has(row.id)) || (streamId !== null && streamId !== row.streamId)) continue;
    const cells = lanes.get(row.streamId) ?? new Map<number, Row[]>();
    const tickets = cells.get(row.wave) ?? [];
    tickets.push(row);
    cells.set(row.wave, tickets);
    lanes.set(row.streamId, cells);
    waves.add(row.wave);
  }
  const columns = [...waves].sort((a, b) => a - b);
  const header = `<th scope="col">${lang === 'zh' ? '路线' : 'Stream'}</th>${columns.map((wave) => `<th scope="col">W${esc(wave)}</th>`).join('')}`;
  const body = streams.filter((stream) => streamId === null || stream.id === streamId).map((stream) => {
    const cells = lanes.get(stream.id), total = num0(stream.total), merged = num0(stream.merged);
    const pct = total ? clamp(merged * 100 / total) : 0;
    return `<tr><th scope="row"><strong>${esc(stream.label)}</strong><small>${merged}/${total}</small><span class="pan-progress" aria-hidden="true"><i style="width:${pct}%"></i></span></th>${columns.map((wave) => {
      const tickets = cells?.get(wave);
      const cards = tickets?.map((row) => ticketCard(row, lang, selectedId)).join('');
      return `<td>${cards ? `<div class="pan-stack">${cards}</div>` : '<span class="pan-empty">—</span>'}</td>`;
    }).join('')}</tr>`;
  }).join('');
  const grid = columns.length ? `<table class="pan-grid"><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table>` : `<p class="empty">${lang === 'zh' ? '暂无票据' : 'No tickets yet.'}</p>`;
  return `<section class="panorama"><div class="pan-viewport" tabindex="0" role="region" aria-label="${lang === 'zh' ? '路线与波次矩阵' : 'Stream by wave matrix'}">${grid}</div><footer class="pan-foot">${lang === 'zh' ? '点击任意票卡查看详情' : 'Select a ticket for details'} · Plan → Stream → Wave → Ticket</footer></section>`;
}

export function createPanorama() {
  const noop = () => {};
  return { mount: (_viewport: HTMLElement | null) => {}, reset: noop, fit: (_animate?: boolean) => {}, zoom: (_factor: number) => {}, centerElement: (_target: HTMLElement) => {}, spotlight: (_streamId: string | null) => {}, center: (_selector: string) => {} };
}
