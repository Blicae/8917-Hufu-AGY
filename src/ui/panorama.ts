import { ACTIVE, HOLD, HOT, esc, mark, num0, stLabel, taskEffectsHTML, taskVisualClass, type Lang, type Row, type Snap, type Stream } from './views.ts';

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

export function overviewControls(mode: 'list' | 'panorama', streams: Stream[], selected: string | null, lang: Lang, tall = false): string {
  const text = (zh: string, en: string) => lang === 'zh' ? zh : en;
  const route = (label: string, id: string | null) => `<button type="button" class="ov-chip route-capsule" data-act="ov-stream"${id === null ? '' : ` data-stream="${esc(id)}" data-pan-focus="${esc(id)}"`} aria-pressed="${selected === id}">${esc(label)}</button>`;
  const toolbar = mode === 'panorama' ? `<div class="pan-toolbar"><span>${text('拖动画布平移 · 滚轮缩放 · 悬停推镜', 'Drag to pan · Scroll to zoom · Hover to focus')}</span><button type="button" class="ov-chip" data-act="pan-fit">${text('全览适应', 'Fit all')}</button><button type="button" class="ov-chip" data-act="pan-focus-active">${text('聚焦活跃波', 'Focus active wave')}</button><button type="button" class="ov-chip" data-act="pan-zoom-out" aria-label="缩小">－</button><button type="button" class="ov-chip" data-act="pan-zoom-in" aria-label="放大">＋</button><button type="button" class="ov-chip" data-act="pan-tall" aria-pressed="${tall}">${tall ? text('标准高度', 'Standard height') : text('加高画布', 'Taller canvas')}</button></div>` : '';
  return `<div class="ov-controls"><div class="ov-modes" role="group" aria-label="${text('总览视图', 'Overview view')}">${(['list', 'panorama'] as const).map((key) =>
    `<button type="button" class="ov-chip" data-act="ov-mode" data-mode="${key}" aria-pressed="${mode === key}">${key === 'list' ? text('列表', 'List') : text('全景沙盘', 'Panorama')}</button>`).join('')}</div>${streams.length > 1
    ? `<div class="ov-routes" role="group" aria-label="${text('筛选路线', 'Filter streams')}">${route(text('全部路线', 'All streams'), null)}${streams.map((s) => route(`${s.label} ${s.merged ?? 0}/${s.total ?? 0}`, s.id)).join('')}</div>`
    : ''}${toolbar}</div>`;
}

const byWave = (a: Row, b: Row) => a.wave - b.wave || a.id.localeCompare(b.id);
export function routeTicket(rows: Row[], streamId: string): Row | undefined {
  const priority = (r: Row) => HOT.has(r.state) ? 0 : edgeTone(r) === 'alert' ? 1
    : r.state === 'ready_to_merge' ? 2 : r.state === 'queued' ? 3 : 4;
  return rows.filter((r) => r.streamId === streamId).sort((a, b) => priority(a) - priority(b) || byWave(a, b))[0];
}

type Point = { x: number; y: number; w: number; h: number };
const CARD_W = 178, CARD_H = 78, STEP_X = 228, STEP_Y = 94, FIRST_X = 218;
const box = ({ x, y, w, h }: Point) => `left:${x}px;top:${y}px;width:${w}px;height:${h}px`;
function edgeTone(r: Row): 'done' | 'live' | 'alert' | 'idle' {
  if (HOLD.has(r.state) || r.state === 'failed' || r.blockedBy.length) return 'alert';
  if (r.state === 'merged') return 'done';
  return HOT.has(r.state) ? 'live' : 'idle';
}
const edge = (from: Point, to: Point, tone: string) => {
  const x1 = from.x + from.w, y1 = from.y + from.h / 2;
  const x2 = to.x, y2 = to.y + to.h / 2;
  const bend = (x2 - x1) * 0.52;
  return `<path class="pan-edge ${tone}" d="M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}"/>`;
};

function topology(rows: Row[]) {
  const sorted = [...rows].sort(byWave), byId = new Map(sorted.map((r) => [r.id, r]));
  const next = new Map<string, Row[]>(), indegree = new Map<string, number>();
  const rank = new Map<string, { wave: number; depth: number }>(), ordered: Row[] = [];
  for (const r of sorted) {
    const deps = [...new Set(r.dependsOn)].filter((id) => id !== r.id && byId.has(id));
    indegree.set(r.id, deps.length);
    for (const id of deps) {
      const children = next.get(id) ?? [];
      children.push(r);
      next.set(id, children);
    }
  }
  const ready = sorted.filter((r) => indegree.get(r.id) === 0);
  for (const r of ready) {
    let wave = r.wave, depth = 0;
    for (const id of r.dependsOn) {
      const upstream = rank.get(id);
      if (!upstream || upstream.wave < wave) continue;
      depth = upstream.wave === wave ? Math.max(depth, upstream.depth + 1) : upstream.depth + 1;
      wave = upstream.wave;
    }
    rank.set(r.id, { wave, depth });
    ordered.push(r);
    for (const child of next.get(r.id) ?? []) {
      const left = (indegree.get(child.id) ?? 1) - 1;
      indegree.set(child.id, left);
      if (left === 0) ready.push(child);
    }
  }
  // Keep partial or older snapshots readable even if a ticket's dependency data is inconsistent.
  for (const r of sorted) {
    if (rank.has(r.id)) continue;
    rank.set(r.id, { wave: r.wave, depth: 0 });
    ordered.push(r);
  }
  return { ordered, rank, next };
}

export function panoramaHTML(s: Snap, rows: Row[], streams: Stream[], streamId: string | null, selectedId: string | undefined, lang: Lang, tall = false): string {
  const text = (zh: string, en: string) => lang === 'zh' ? zh : en;
  const { ordered, rank, next } = topology(rows);
  const shown = streams.filter((stream) => streamId === null || stream.id === streamId);
  const grouped = new Map<string, Row[]>(shown.map((stream) => [stream.id, []]));
  const depths = new Map<number, number>();
  for (const r of ordered) {
    const group = grouped.get(r.streamId);
    if (!group) continue;
    const { wave, depth } = rank.get(r.id)!;
    group.push(r);
    depths.set(wave, Math.max(depths.get(wave) ?? 0, depth + 1));
  }
  let nextX = FIRST_X;
  const columns = new Map<number, number>();
  for (const wave of [...depths.keys()].sort((a, b) => a - b)) {
    columns.set(wave, nextX);
    nextX += depths.get(wave)! * STEP_X;
  }
  const targetX = Math.max(nextX, FIRST_X + STEP_X) + 2;
  let top = 46;
  const points = new Map<string, Point>(), nodes: string[] = [], chassis: string[] = [];
  const lanes = shown.map((stream) => {
    const heights = new Map<number, number>();
    let stacks = 1;
    for (const r of grouped.get(stream.id) ?? []) {
      const { wave, depth } = rank.get(r.id)!;
      const x = columns.get(wave)! + depth * STEP_X, i = heights.get(x) ?? 0;
      heights.set(x, i + 1);
      stacks = Math.max(stacks, i + 1);
      const point = { x, y: top + 36 + i * STEP_Y, w: CARD_W, h: CARD_H };
      points.set(r.id, point);
      nodes.push(`<button type="button" class="pan-node ${edgeTone(r)} ${taskVisualClass(r)}" style="${box(point)}" data-act="pan-ticket" data-id="${esc(r.id)}" data-stream="${esc(r.streamId)}" aria-expanded="${r.id === selectedId}" title="${esc(r.title)}">${taskEffectsHTML(r)}<span class="pan-node-top"><code class="tk-id">${esc(r.id)}</code><span aria-label="${esc(r.executor)}" role="img" title="${esc(r.executor)}">${mark(r.executor)}</span></span><strong>${esc(r.title)}</strong><span class="pan-status">${esc(stLabel(r.state, lang))}${r.blockedBy.length ? ` · ${text('上游阻塞', 'Blocked')}` : ''}</span></button>`);
    }
    const lane = { x: FIRST_X - 38, y: top - 14, w: targetX - FIRST_X + 50, h: 70 + stacks * STEP_Y };
    for (const wave of [...new Set((grouped.get(stream.id) ?? []).map((r) => r.wave))]) {
      const cards = (grouped.get(stream.id) ?? []).filter((r) => r.wave === wave).map((r) => points.get(r.id)!).filter(Boolean);
      if (!cards.length) continue;
      const x = Math.min(...cards.map((card) => card.x)) - 12, y = Math.min(...cards.map((card) => card.y)) - 25;
      const right = Math.max(...cards.map((card) => card.x + card.w)) + 12, bottom = Math.max(...cards.map((card) => card.y + card.h)) + 12;
      chassis.push(`<div class="pan-chassis" style="left:${x}px;top:${y}px;width:${right - x}px;height:${bottom - y}px"><span>波次 ${esc(wave)} · ${cards.length} 票</span></div>`);
    }
    top += lane.h + 18;
    const label = `${stream.merged ?? 0}/${stream.total ?? 0} ${text('已合入', 'merged')}`;
    return `<div class="pan-lane pan-zone" data-stream="${esc(stream.id)}" style="${box(lane)}"><span title="${esc(stream.label)}">${esc(stream.label)}</span><small>${esc(label)}${stream.active ? ` · ${esc(stream.active)} ${text('推进中', 'active')}` : ''}</small></div>`;
  });
  const height = Math.max(200, top + 6), width = targetX + 142;
  const source = { x: 24, y: Math.round((height - 70) / 2), w: 145, h: 70 };
  const sink = { x: targetX, y: source.y, w: 112, h: 70 };
  const edges: string[] = [];
  const byId = new Map(ordered.map((r) => [r.id, r]));
  for (const r of ordered) {
    const point = points.get(r.id);
    if (!point) continue;
    let hasParent = false;
    for (const id of new Set(r.dependsOn)) {
      const from = points.get(id), upstream = byId.get(id);
      if (!from || !upstream || from.x >= point.x) continue;
      const tone = edgeTone(upstream);
      edges.push(edge(from, point, tone === 'done' ? tone : edgeTone(r) === 'alert' ? 'alert' : tone));
      hasParent = true;
    }
    if (!hasParent) edges.push(edge(source, point, edgeTone(r)));
    // 跨路线依赖决定先后，合流口接收各路线自己的末票。
    if (!(next.get(r.id) ?? []).some((child) => child.streamId === r.streamId && (points.get(child.id)?.x ?? 0) > point.x)) {
      edges.push(edge(point, sink, edgeTone(r)));
    }
  }
  if (!points.size) edges.push(edge(source, sink, 'idle'));
  const waves = [...columns].map(([wave, x]) => `<span class="pan-wave" style="left:${x}px">${text('波次', 'Wave')} ${esc(wave)}</span>`).join('');
  const goal = s.plan?.goal || s.plan?.campaign_id || s.repo || text('当前计划', 'Current plan');
  const branch = s.target_branch || rows.find((r) => r.target)?.target || 'main';
  const empty = !points.size ? `<p class="pan-empty" style="top:${source.y - 7}px">${text('工单出现后，将沿路线流向合流口。', 'Tickets will flow along their streams as they arrive.')}</p>` : '';
  return `<section class="panorama${tall ? ' tall' : ''}">
<div class="pan-viewport" role="region" aria-label="${text('多路合流全景沙盘', 'Stream panorama')}"><div class="pan-stage" style="width:${width}px;height:${height}px">
${lanes.join('')}${chassis.join('')}<svg class="pan-ink" viewBox="0 0 ${width} ${height}" aria-hidden="true">${edges.join('')}</svg>${waves}${nodes.join('')}${empty}
<div class="pan-anchor pan-source" style="${box(source)}" title="${esc(goal)}"><small>${text('计划源头', 'Plan')}</small><strong>${esc(goal)}</strong></div>
<div class="pan-anchor pan-target" style="${box(sink)}" title="${esc(branch)}"><small>${text('合流', 'Merge into')}</small><code>${esc(branch)}</code></div>
</div></div></section>`;
}

export function createPanorama() {
  let viewport: HTMLElement | null = null, stage: HTMLElement | null = null, ac: AbortController | null = null;
  let panX = 0, panY = 0, zoom = 1, fitted = true, positioned = false;
  let drag: { id: number; x: number; y: number } | null = null;
  const bounded = (z: number) => Math.max(0.55, Math.min(1.6, z));
  const paint = (smooth = false) => {
    if (!stage) return;
    stage.classList.toggle('pan-ease', smooth);
    stage.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  };
  const fit = (smooth = false) => {
    if (!viewport || !stage || !viewport.clientWidth) return;
    const w = stage.offsetWidth, h = stage.offsetHeight;
    zoom = Math.min(1, Math.max(1, viewport.clientWidth - 24) / w, Math.max(1, viewport.clientHeight - 24) / h);
    panX = Math.max(0, (viewport.clientWidth - w * zoom) / 2);
    panY = Math.max(0, (viewport.clientHeight - h * zoom) / 2);
    fitted = positioned = true;
    paint(smooth);
  };
  const center = (target: HTMLElement) => {
    if (!viewport || !stage) return;
    const width = viewport.clientWidth, height = viewport.clientHeight;
    const next = bounded(Math.min(1.12, (width - 36) / target.offsetWidth, (height - 36) / target.offsetHeight));
    // Read the starting layout before transitioning a newly mounted scene.
    stage.getBoundingClientRect();
    zoom = next;
    panX = width / 2 - (target.offsetLeft + target.offsetWidth / 2) * zoom;
    panY = height / 2 - (target.offsetTop + target.offsetHeight / 2) * zoom;
    fitted = false;
    paint(true);
  };
  const size = new ResizeObserver(() => { if (fitted) fit(); });
  return {
    reset() { fitted = true; positioned = false; },
    mount(el: HTMLElement | null) {
      if (el === viewport && stage === el?.querySelector('.pan-stage')) return;
      ac?.abort(); ac = new AbortController();
      size.disconnect();
      viewport = el;
      stage = viewport?.querySelector<HTMLElement>('.pan-stage') ?? null;
      drag = null;
      if (!viewport || !stage) return;
      if (fitted || !positioned) fit(); else paint();
      size.observe(viewport);
      viewport.addEventListener('focusin', (e) => {
        if (!(e.target instanceof HTMLElement) || !e.target.matches('.pan-node:focus-visible')) return;
        const area = (e.currentTarget as HTMLElement).getBoundingClientRect(), card = e.target.getBoundingClientRect();
        if (card.left < area.left || card.right > area.right || card.top < area.top || card.bottom > area.bottom) center(e.target);
      }, { signal: ac.signal });
      viewport.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || drag || (e.target instanceof Element && e.target.closest('button'))) return;
        const surface = e.currentTarget as HTMLElement;
        drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
        surface.setPointerCapture(e.pointerId);
        surface.classList.add('pan-dragging');
      }, { signal: ac.signal });
      viewport.addEventListener('pointermove', (e) => {
        if (drag?.id !== e.pointerId) return;
        panX += e.clientX - drag.x;
        panY += e.clientY - drag.y;
        drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
        fitted = false;
        paint();
      }, { signal: ac.signal });
      viewport.addEventListener('lostpointercapture', (e) => {
        if (drag?.id === e.pointerId) drag = null;
        (e.currentTarget as HTMLElement).classList.remove('pan-dragging');
      }, { signal: ac.signal });
      viewport.addEventListener('wheel', (e) => {
        e.preventDefault();
        const surface = e.currentTarget as HTMLElement;
        if (zoom < 0.55 && e.deltaY >= 0) return;
        const bounds = surface.getBoundingClientRect(), x = e.clientX - bounds.left, y = e.clientY - bounds.top;
        const gain = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? surface.clientHeight : 1;
        const next = bounded(zoom * Math.exp(-e.deltaY * gain * 0.0015));
        panX = x - (x - panX) * next / zoom;
        panY = y - (y - panY) * next / zoom;
        zoom = next;
        fitted = false;
        paint();
      }, { passive: false, signal: ac.signal });
    },
    fit,
    zoom(factor: number) {
      if (!viewport) return;
      const next = bounded(zoom * factor), x = viewport.clientWidth / 2, y = viewport.clientHeight / 2;
      panX = x - (x - panX) * next / zoom; panY = y - (y - panY) * next / zoom;
      zoom = next; fitted = false; paint(true);
    },
    centerElement(target: HTMLElement) { center(target); },
    spotlight(streamId: string | null) {
      if (!stage) return;
      for (const el of stage.querySelectorAll<HTMLElement>('.pan-zone, .pan-node')) {
        el.classList.toggle('pan-spotlight', Boolean(streamId && el.dataset.stream === streamId));
      }
    },
    center(selector: string) {
      const target = stage?.querySelector<HTMLElement>(selector);
      if (target) center(target);
    },
  };
}
