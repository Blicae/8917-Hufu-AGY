import { ACTIVE, HOLD, HOT, clamp, clean, esc, num0, planMemberIds, rawTitle, stLabel, taskEffectsHTML, taskVisualClass, type Lang, type Row, type Snap, type Stream } from './views.ts';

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
  return [...streams.values()].map((st) => {
    const c = counts.get(st.id);
    return {
      ...st,
      label: st.label || (st.id === 'default' ? '主干路线' : st.id),
      total: num0(st.total, c?.total), merged: num0(st.merged, c?.merged), active: num0(st.active, c?.active),
    };
  });
}

export function overviewControls(streams: Stream[], selected: string | null, lang: Lang, showHistory = false, historyN = 0): string {
  const route = (label: string, id: string | null) => `<button type="button" class="ov-chip route-capsule" data-act="ov-stream"${id === null ? '' : ` data-stream="${esc(id)}"`} aria-pressed="${selected === id}">${esc(label)}</button>`;
  const historyLabel = showHistory ? (lang === 'zh' ? '仅当前计划' : 'Current plan only') : (lang === 'zh' ? `历史 (+${historyN})` : `History (+${historyN})`);
  const history = historyN > 0 || showHistory ? `<button type="button" class="ov-chip" data-act="pan-history" aria-pressed="${showHistory}">${esc(historyLabel)}</button>` : '';
  return `<div class="ov-controls"><div class="ov-routes" role="group" aria-label="${lang === 'zh' ? '筛选路线' : 'Filter streams'}">${route(lang === 'zh' ? '全部路线' : 'All streams', null)}${streams.map((s) => route(`${s.label} ${s.merged ?? 0}/${s.total ?? 0}`, s.id)).join('')}</div>${history}</div>`;
}

type Rect = { x: number; y: number; w: number; h: number };
const CARD_W = 186, CARD_H = 74, COL_STEP = 232, ROW_STEP = 84, LANE_X = 14, LABEL_W = 128, FIRST_X = 158;
const box = ({ x, y, w, h }: Rect) => `left:${x}px;top:${y}px;width:${w}px;height:${h}px`;
const toneOf = (r: Row): 'alert' | 'done' | 'review' | 'live' | 'idle' => (
  HOLD.has(r.state) || r.state === 'failed' || r.blockedBy.length ? 'alert'
    : r.state === 'merged' ? 'done' : r.state === 'reviewing' ? 'review' : HOT.has(r.state) ? 'live' : 'idle'
);

function wirePath(from: Rect, to: Rect): string {
  const x1 = from.x + from.w, y1 = from.y + from.h / 2;
  const x2 = to.x, y2 = to.y + to.h / 2;
  if (x2 >= x1 + 12) {
    const bend = Math.max(28, (x2 - x1) * 0.48);
    return `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`;
  }
  const midX = Math.max(x1, x2) + 26;
  return `M${x1},${y1} C${midX},${y1} ${midX},${y2} ${x2 + to.w},${y2}`;
}

function ticketCard(r: Row, point: Rect, lang: Lang, selectedId?: string): string {
  const tone = toneOf(r);
  const title = rawTitle(r.title);
  const executor = r.executor ? `<span class="pan-exec" title="${esc(r.executor)}">${esc(r.executor)}</span>` : '';
  const blocked = r.blockedBy.length ? (lang === 'zh' ? ' · 上游阻塞' : ' · Blocked') : '';
  const seal = r.state === 'merged' ? '<span class="pan-seal" aria-hidden="true">合</span>' : '';
  return `<button type="button" class="pan-node ${tone} ${taskVisualClass(r)}" style="${box(point)}" data-act="pan-ticket" data-id="${esc(r.id)}" data-stream="${esc(r.streamId)}" data-wave="${esc(r.wave)}" aria-expanded="${r.id === selectedId}" title="${esc(title)}">${taskEffectsHTML(r)}${seal}<span class="pan-node-top"><code class="tk-id">${esc(r.id)}</code>${executor}</span><strong>${clean(title)}</strong><span class="pan-status">${esc(stLabel(r.state, lang) + blocked)}</span></button>`;
}

export function panoramaHTML(s: Snap, rows: Row[], streams: Stream[], streamId: string | null, selectedId: string | undefined, lang: Lang, showHistory = false): string {
  const members = showHistory ? null : planMemberIds(s);
  const lanes = new Map<string, Map<number, Row[]>>();
  const waves = new Set<number>();
  const kept: Row[] = [];
  for (const row of rows) {
    if ((members && !members.has(row.id)) || (streamId !== null && streamId !== row.streamId)) continue;
    const cells = lanes.get(row.streamId) ?? new Map<number, Row[]>();
    const list = cells.get(row.wave) ?? [];
    list.push(row);
    cells.set(row.wave, list);
    lanes.set(row.streamId, cells);
    waves.add(row.wave);
    kept.push(row);
  }
  const columns = [...waves].sort((a, b) => a - b);
  const shownStreams = streams.filter((st) => (streamId === null || st.id === streamId) && (lanes.has(st.id) || (s.plan?.streams ?? []).some((p) => p.id === st.id)));
  const colX = new Map<number, number>(columns.map((w, i) => [w, FIRST_X + i * COL_STEP]));
  const worldW = Math.max(FIRST_X + Math.max(1, columns.length) * COL_STEP + 24, 720);

  const waveHeaders = columns.map((wave) => {
    const rawSlot = s.plan?.wave_slots?.[String(wave)];
    const slotLabel = typeof rawSlot === 'string' ? rawSlot : (rawSlot?.label ?? '');
    const title = slotLabel && !/^W\d+/i.test(slotLabel) ? `W${wave} · ${slotLabel}` : (slotLabel || `W${wave}`);
    const x = colX.get(wave)!;
    return `<div class="pan-col-hd" style="left:${x}px;width:${CARD_W}px" title="${esc(title)}"><span class="pan-col-tag">W${esc(wave)}</span><span class="pan-col-name">${esc(title.replace(/^W\d+\s*[·\-:]?\s*/i, ''))}</span></div>`;
  }).join('');

  let top = 52;
  const points = new Map<string, Rect>();
  const byId = new Map<string, Row>(kept.map((r) => [r.id, r]));
  const laneEls: string[] = [];
  const nodeEls: string[] = [];

  for (const st of shownStreams) {
    const cells = lanes.get(st.id);
    let maxStack = 1;
    if (cells) for (const list of cells.values()) maxStack = Math.max(maxStack, list.length);
    const laneH = Math.max(96, 20 + maxStack * ROW_STEP);
    const total = num0(st.total), merged = num0(st.merged), pct = total ? clamp(merged * 100 / total) : 0;
    laneEls.push(
      `<div class="pan-lane" data-stream="${esc(st.id)}" style="left:${LANE_X}px;top:${top}px;width:${worldW - LANE_X * 2}px;height:${laneH}px">` +
      `<div class="pan-lane-hd" style="width:${LABEL_W}px"><strong title="${esc(st.label)}">${esc(st.label)}</strong><small>${merged}/${total}${st.active ? ` · ${st.active} 推进` : ''}</small><span class="pan-progress" aria-hidden="true"><i style="width:${pct}%"></i></span></div></div>`,
    );
    if (cells) {
      for (const wave of columns) {
        const list = cells.get(wave);
        if (!list?.length) continue;
        const x = colX.get(wave)!;
        list.forEach((row, i) => {
          const rect: Rect = { x, y: top + 12 + i * ROW_STEP, w: CARD_W, h: CARD_H };
          points.set(row.id, rect);
          nodeEls.push(ticketCard(row, rect, lang, selectedId));
        });
      }
    }
    top += laneH + 12;
  }

  const worldH = Math.max(260, top + 24);
  const edgeKeys = new Set<string>();
  const edges: string[] = [];
  const pushEdge = (fromId: string, toId: string, kind: 'dep' | 'flow', tone: string) => {
    const key = `${fromId}->${toId}`;
    if (edgeKeys.has(key)) return;
    const from = points.get(fromId), to = points.get(toId);
    if (!from || !to) return;
    edgeKeys.add(key);
    const hi = selectedId ? (fromId === selectedId || toId === selectedId ? ' wire-hi' : ' wire-dim') : '';
    edges.push(`<path class="pan-wire ${kind} ${tone}${hi}" data-from="${esc(fromId)}" data-to="${esc(toId)}" d="${wirePath(from, to)}" marker-end="url(#pan-arr-${kind === 'flow' ? 'flow' : tone})"/>`);
  };

  // 1. Real explicit depends_on DAG edges across any stream or wave.
  for (const r of kept) {
    for (const depId of new Set(r.dependsOn)) {
      if (depId === r.id || !points.has(depId)) continue;
      const up = byId.get(depId);
      const tone = up && toneOf(up) === 'done' ? 'done' : toneOf(r);
      pushEdge(depId, r.id, 'dep', tone);
    }
  }
  // 2. Subtle same-stream wave-to-wave flow connectors when no explicit dep bridges adjacent waves.
  for (const st of shownStreams) {
    const cells = lanes.get(st.id);
    if (!cells) continue;
    const occupied = columns.filter((w) => (cells.get(w)?.length ?? 0) > 0);
    for (let i = 0; i < occupied.length - 1; i++) {
      const prev = cells.get(occupied[i]!)![0]!, next = cells.get(occupied[i + 1]!)![0]!;
      if (!edgeKeys.has(`${prev.id}->${next.id}`)) {
        pushEdge(prev.id, next.id, 'flow', toneOf(prev) === 'done' && toneOf(next) === 'done' ? 'done' : 'idle');
      }
    }
  }

  const marker = (id: string, cls: string) => `<marker id="pan-arr-${id}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path class="pan-arrow ${cls}" d="M0,1 L7,4 L0,7 z"/></marker>`;
  const defs = `<defs>${marker('done', 'done')}${marker('live', 'live')}${marker('review', 'review')}${marker('alert', 'alert')}${marker('idle', 'idle')}${marker('flow', 'flow')}</defs>`;
  const stage = kept.length
    ? `<div class="pan-stage" data-w="${worldW}" data-h="${worldH}" style="width:${worldW}px;height:${worldH}px">${waveHeaders}${laneEls.join('')}<svg class="pan-wires" width="${worldW}" height="${worldH}" viewBox="0 0 ${worldW} ${worldH}" aria-hidden="true">${defs}${edges.join('')}</svg>${nodeEls.join('')}</div>`
    : `<p class="empty pan-empty-msg">${lang === 'zh' ? '暂无票据，立项发波后将在此呈现自由 DAG 沙盘。' : 'No tickets yet.'}</p>`;
  const hud = kept.length
    ? `<div class="pan-hud" role="toolbar" aria-label="${lang === 'zh' ? '沙盘缩放控制' : 'Canvas zoom'}"><button type="button" data-act="pan-fit" title="${lang === 'zh' ? '适应画布' : 'Fit'}">${lang === 'zh' ? '适应' : 'Fit'}</button><button type="button" data-act="pan-zoom-out" aria-label="${lang === 'zh' ? '缩小' : 'Zoom out'}">－</button><button type="button" class="pan-zoom-pct" data-act="pan-zoom-100" title="${lang === 'zh' ? '恢复 100%' : 'Reset 100%'}">100%</button><button type="button" data-act="pan-zoom-in" aria-label="${lang === 'zh' ? '放大' : 'Zoom in'}">＋</button></div>`
    : '';
  return `<section class="panorama"><div class="pan-viewport" tabindex="0" role="region" aria-label="${lang === 'zh' ? '自由拖拽与连线沙盘' : 'Interactive DAG sandbox'}">${stage}</div>${hud}<footer class="pan-foot">${lang === 'zh' ? '自由拖拽平移 · 滚轮缩放 · 点击票卡高亮连线并查详情' : 'Drag to pan · Scroll to zoom · Click card for details'} · Plan → Stream → Wave → Ticket</footer></section>`;
}

export function createPanorama() {
  let viewport: HTMLElement | null = null, stage: HTMLElement | null = null, pctEl: HTMLElement | null = null, ac: AbortController | null = null;
  let panX = 16, panY = 12, zoom = 0.85, fitted = true, positioned = false;
  let drag: { id: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean } | null = null;
  let suppressClickUntil = 0;
  const bounded = (z: number) => Math.max(0.45, Math.min(1.85, z));
  const paint = (smooth = false) => {
    if (!stage) return;
    stage.classList.toggle('pan-ease', smooth);
    stage.style.transform = `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0) scale(${zoom.toFixed(3)})`;
    if (pctEl) pctEl.textContent = `${Math.round(zoom * 100)}%`;
  };
  const stageSize = () => ({
    w: Number(stage?.dataset.w) || stage?.offsetWidth || 960,
    h: Number(stage?.dataset.h) || stage?.offsetHeight || 560,
  });
  const fit = (smooth = false) => {
    if (!viewport || !stage || !viewport.clientWidth) return;
    const { w, h } = stageSize();
    const fitW = Math.max(1, viewport.clientWidth - 28) / w;
    const fitH = Math.max(1, viewport.clientHeight - 28) / h;
    // Fit the whole active campaign cleanly without clipping W5/S6, while capping floor so cards stay readable.
    zoom = bounded(Math.max(0.52, Math.min(1, fitW, fitH)));
    panX = Math.max(12, (viewport.clientWidth - w * zoom) / 2);
    panY = Math.max(10, (viewport.clientHeight - h * zoom) / 2);
    fitted = positioned = true;
    paint(smooth);
  };
  const zoomTo = (next: number, cx?: number, cy?: number, smooth = false) => {
    if (!viewport || !stage) return;
    const target = bounded(next);
    const x = cx ?? viewport.clientWidth / 2, y = cy ?? viewport.clientHeight / 2;
    panX = x - (x - panX) * (target / zoom);
    panY = y - (y - panY) * (target / zoom);
    zoom = target;
    fitted = false;
    paint(smooth);
  };
  const reset100 = () => {
    if (!viewport || !stage) return;
    zoom = 1;
    panX = 16;
    panY = 12;
    fitted = false;
    paint(true);
  };
  const highlightTicket = (id: string | null) => {
    if (!stage) return;
    const wires = stage.querySelectorAll<SVGPathElement>('.pan-wire');
    for (const wire of wires) {
      const hit = Boolean(id && (wire.dataset.from === id || wire.dataset.to === id));
      wire.classList.toggle('wire-hi', hit);
      wire.classList.toggle('wire-dim', Boolean(id && !hit));
    }
  };
  const size = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (fitted) fit(); }) : null;
  return {
    reset() { fitted = true; positioned = false; },
    mount(el: HTMLElement | null) {
      const nextStage = el?.querySelector<HTMLElement>('.pan-stage') ?? null;
      pctEl = el?.parentElement?.querySelector<HTMLElement>('.pan-zoom-pct') ?? null;
      if (el === viewport && stage === nextStage) return;
      ac?.abort(); ac = new AbortController();
      size?.disconnect();
      viewport = el;
      stage = nextStage;
      drag = null;
      if (!viewport || !stage) return;
      if (fitted || !positioned) fit(); else paint();
      size?.observe(viewport);
      viewport.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || drag) return;
        drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false };
      }, { signal: ac.signal });
      viewport.addEventListener('pointermove', (e) => {
        if (drag?.id !== e.pointerId) return;
        const dx = e.clientX - drag.lastX, dy = e.clientY - drag.lastY;
        if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 4) {
          drag.moved = true;
          try { viewport?.setPointerCapture(e.pointerId); } catch {}
          viewport?.classList.add('pan-dragging');
        }
        if (!drag.moved) return;
        panX += dx;
        panY += dy;
        drag.lastX = e.clientX;
        drag.lastY = e.clientY;
        fitted = false;
        paint();
      }, { signal: ac.signal });
      const endDrag = (e: PointerEvent) => {
        if (drag?.id !== e.pointerId) return;
        if (drag.moved) suppressClickUntil = Date.now() + 180;
        drag = null;
        viewport?.classList.remove('pan-dragging');
      };
      viewport.addEventListener('pointerup', endDrag, { signal: ac.signal });
      viewport.addEventListener('pointercancel', endDrag, { signal: ac.signal });
      viewport.addEventListener('lostpointercapture', endDrag, { signal: ac.signal });
      viewport.addEventListener('click', (e) => {
        if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); }
      }, { capture: true, signal: ac.signal });
      viewport.addEventListener('wheel', (e) => {
        e.preventDefault();
        const surface = e.currentTarget as HTMLElement;
        const bounds = surface.getBoundingClientRect();
        const gain = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? surface.clientHeight : 1;
        zoomTo(zoom * Math.exp(-e.deltaY * gain * 0.0014), e.clientX - bounds.left, e.clientY - bounds.top, false);
      }, { passive: false, signal: ac.signal });
    },
    fit,
    zoom(factor: number) { zoomTo(zoom * factor, undefined, undefined, true); },
    reset100,
    highlightTicket,
  };
}
