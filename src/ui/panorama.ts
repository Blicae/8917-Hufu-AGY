import { ACTIVE, HOLD, HOT, campaignsOf, clamp, clean, esc, hostTxt, mark, num0, planMemberIds, rawTitle, stLabel, taskEffectsHTML, taskVisualClass, waveKeyOf, type Lang, type Row, type Snap, type Stream } from './views.ts';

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
  const route = (label: string, id: string | null) => `<button type="button" class="ov-chip route-capsule" data-act="ov-stream"${id === null ? '' : ` data-stream="${esc(id)}" data-hover-stream="${esc(id)}"`} aria-pressed="${selected === id}">${esc(label)}</button>`;
  const historyLabel = showHistory ? (lang === 'zh' ? '仅当前计划' : 'Current plan only') : (lang === 'zh' ? `历史 (+${historyN})` : `History (+${historyN})`);
  const history = historyN > 0 || showHistory ? `<button type="button" class="ov-chip" data-act="pan-history" aria-pressed="${showHistory}">${esc(historyLabel)}</button>` : '';
  return `<div class="ov-controls"><div class="ov-routes" role="group" aria-label="${lang === 'zh' ? '筛选路线' : 'Filter streams'}">${route(lang === 'zh' ? '全部路线' : 'All streams', null)}${streams.map((s) => route(`${s.label} ${s.merged ?? 0}/${s.total ?? 0}`, s.id)).join('')}</div>${history}</div>`;
}

const CN_NUM = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const waveTitleCn = (w: number, lang: Lang) => (lang === 'zh' ? `第${CN_NUM[w] ?? w}波` : `W${w}`);
const CHASSIS_W = 296, X_WAVE_STEP = 348, BASE_X = 36, BASE_Y = 74, ZONE_HEAD = 52, ZONE_PAD = 74, ZONE_GAP = 36, COL_GAP = 64;

const SLOT_SHORT: Record<string, string> = {
  'std-feature-dual': '标准特性双审',
  'safe-refactor-guard': '安全重构守卫',
  'parallel-test-fill': '并行补测',
  'triage-race-3x': '三路竞速分诊',
};

function cardStatusBadge(r: Row, lang: Lang): string {
  if (r.state === 'running' || r.state === 'launching') {
    const cls = r.host === 'local' ? 'coding-loc' : 'coding-rem';
    return `<span class="wt-st st-${cls}"><span class="st-dot ${cls}"></span><span>${esc(stLabel(r.state, lang))}</span></span>`;
  }
  if (r.state === 'reviewing') return `<span class="wt-st st-rev"><span class="spin-ring"></span><span>${esc(stLabel(r.state, lang))}</span></span>`;
  if (r.state === 'merged') return `<span class="wt-st st-ok"><span>${esc(stLabel(r.state, lang))}</span></span>`;
  if (HOLD.has(r.state) || r.state === 'failed' || r.state === 'ready_to_merge') return `<span class="wt-st st-err"><span class="st-dot err"></span><span>${esc(stLabel(r.state, lang))}</span></span>`;
  return `<span class="wt-st"><span class="st-dot"></span><span>${esc(stLabel(r.state, lang))}</span></span>`;
}

export type PanoramaRenderOpts = {
  expanded?: ReadonlySet<string>;
  flashId?: string | null;
  detailOf?: (row: Row) => string;
  campaignId?: string | null;
};
type CampBox = { cid: string; title: string; goal: string; plan: Snap['plan']; rows: Row[]; byWave: Map<number, Row[]>; waves: number[]; col: number; x: number; y: number; zoneW: number; maxH: number; status: string; merged: number; activeWave: number };
/** 战役间跨框依赖 → 最长上游路径深度（无上游 col=0）；成环时按稳定顺序回退到 0，零第三方图布局库。 */
function campaignColumns(order: string[], ups: Map<string, Set<string>>): Map<string, number> {
  const col = new Map<string, number>();
  const visiting = new Set<string>();
  const depth = (cid: string): number => {
    const known = col.get(cid);
    if (known !== undefined) return known;
    if (visiting.has(cid)) return 0;
    visiting.add(cid);
    let d = 0;
    for (const up of [...(ups.get(cid) ?? [])].sort()) d = Math.max(d, depth(up) + 1);
    visiting.delete(cid);
    col.set(cid, d);
    return d;
  };
  for (const cid of order) depth(cid);
  return col;
}

function warTileHTML(
  r: Row, streamLabel: string, streamIdx: number, downstream: string[], lang: Lang,
  isOpen: boolean, isFlash: boolean, detailHtml: string, waveKey: string,
): string {
  const title = rawTitle(r.title);
  const hostCls = r.host === 'local' ? 'local' : 'compute';
  const execText = r.mv || r.executor || '待分配';
  const shortStream = streamLabel.split(/\s+/)[0] || streamLabel;
  const blocked = r.blockedBy.length ? `<div class="wtd-block">阻塞等待：${esc(r.blockedBy.join(', '))}</div>` : '';
  const depsLine = `${r.dependsOn.length ? r.dependsOn.join(', ') : '首波直发'} → ${downstream.length ? downstream.join(', ') : '波末收口'}`;
  const inlineBody = isOpen
    ? `<div class="wt-detail" data-detail-inner="${esc(r.id)}"><div class="wtd-title">${clean(title)}</div>${blocked}<div class="wtd-kv"><span class="wtd-k">前后依赖</span><span class="wtd-v">${esc(depsLine)}</span><span class="wtd-k">执勤通道</span><span class="wtd-v">${esc(hostTxt(r.host))} · ${esc(execText)}${r.th ? ` (${esc(r.th)})` : ''}</span>${r.branch ? `<span class="wtd-k">作业分支</span><span class="wtd-v">${esc(r.branch)}</span>` : ''}${r.liveActivity ? `<span class="wtd-k">实时动态</span><span class="wtd-v">${clean(r.liveActivity)}</span>` : ''}</div>${detailHtml || `<div class="wtd-actions"><button type="button" class="plan-md-chip" data-act="jump-ticket" data-id="${esc(r.id)}">查看战报流水 ↗</button></div>`}</div>`
    : '';
  return `<article class="war-tile ${taskVisualClass(r)}${isFlash ? ' flash-target' : ''}${isOpen ? ' is-open' : ''}" data-card-id="${esc(r.id)}" data-deps="${esc(r.dependsOn.join(','))}" data-stream="${esc(r.streamId)}" data-wave="${esc(waveKey)}" data-act="pan-ticket" data-id="${esc(r.id)}" role="button" tabindex="0" aria-expanded="${isOpen}" title="${esc(title)}">${taskEffectsHTML(r)}<div class="wt-r1"><span class="wt-id">${esc(r.id)}</span><span class="wt-name">${clean(title)}</span>${cardStatusBadge(r, lang)}</div><div class="wt-r2"><div class="wt-exec">${mark(r.executor)}<span class="host-tag ${hostCls}">${esc(hostTxt(r.host))}</span><span class="wt-model">${esc(execText)}</span></div><span class="wt-stream-pill st-col-${streamIdx % 6}" title="Stream: ${esc(streamLabel)}">${esc(shortStream)}</span></div><div class="acc ${isOpen ? 'open' : ''}"><div class="acc-in">${inlineBody}</div></div></article>`;
}

export function panoramaHTML(
  s: Snap, rows: Row[], streams: Stream[], streamId: string | null,
  selectedOrExpanded: string | ReadonlySet<string> | undefined, lang: Lang,
  showHistory = false, opts: PanoramaRenderOpts = {},
): string {
  const expanded = opts.expanded ?? (typeof selectedOrExpanded === 'string' ? new Set([selectedOrExpanded]) : (selectedOrExpanded ?? new Set<string>()));
  const camps = campaignsOf(s), multi = camps.length > 0;
  // 多战役快照按票归属分框，不再用单 plan 成员表过滤；旧快照保持逐字节兼容。
  const members = multi || showHistory ? null : planMemberIds(s);
  const kept: Row[] = [];
  for (const row of rows) {
    if ((members && !members.has(row.id)) || (streamId !== null && streamId !== row.streamId)) continue;
    kept.push(row);
  }
  const streamOrder = new Map(streams.map((st, idx) => [st.id, idx]));
  const streamName = new Map(streams.map((st) => [st.id, st.label || st.id]));
  const downstreamOf = new Map<string, string[]>();
  const keptIds = new Set(kept.map((r) => r.id));
  for (const r of kept) {
    for (const dep of r.dependsOn) {
      if (!keptIds.has(dep) || dep === r.id) continue;
      const list = downstreamOf.get(dep) ?? [];
      if (!list.includes(r.id)) list.push(r.id);
      downstreamOf.set(dep, list);
    }
  }

  const known = new Set(camps.map((c) => c.id));
  const campOf = new Map(kept.map((r) => [r.id, multi && known.has(r.campaignId) ? r.campaignId : '']));
  const groups = new Map<string, Row[]>();
  for (const r of kept) { const cid = campOf.get(r.id) ?? '', list = groups.get(cid); if (list) list.push(r); else groups.set(cid, [r]); }
  const order = [...groups.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  const ups = new Map<string, Set<string>>();
  for (const r of kept) {
    const to = campOf.get(r.id) ?? '';
    for (const dep of new Set(r.dependsOn)) {
      const from = campOf.get(dep);
      if (from === undefined || dep === r.id || from === to) continue;
      const set = ups.get(to);
      if (set) set.add(from); else ups.set(to, new Set([from]));
    }
  }
  const colOf = campaignColumns(order, ups);
  const boxes: CampBox[] = order.map((cid) => {
    const list = groups.get(cid) ?? [], byWave = new Map<number, Row[]>();
    for (const r of list) { const w = byWave.get(r.wave); if (w) w.push(r); else byWave.set(r.wave, [r]); }
    const waves = [...byWave.keys()].sort((a, b) => a - b);
    const merged = list.filter((r) => r.state === 'merged').length;
    const matched = cid ? camps.find((c) => c.id === cid) : null;
    const plan = cid ? (matched?.plan ?? null) : (s.plan ?? null);
    const named = cid || s.plan?.campaign_id || '';
    return {
      cid, rows: list, byWave, waves, merged, plan,
      status: list.length > 0 && merged === list.length ? 'completed' : list.some((r) => HOT.has(r.state)) ? 'executing' : 'planning',
      activeWave: list.find((r) => r.state !== 'merged' && r.state !== 'stopped')?.wave ?? waves[waves.length - 1] ?? 1,
      maxH: Math.max(260, ...waves.map((w) => 118 + (byWave.get(w)?.length ?? 0) * 90)),
      zoneW: Math.max(460, waves.length * X_WAVE_STEP - (X_WAVE_STEP - CHASSIS_W) + 40),
      title: named ? `战役 ${named}` : (lang === 'zh' ? '当前战役' : 'Active campaign'),
      goal: plan?.goal || (lang === 'zh' ? '尚未登记战役目标' : 'No campaign goal'),
      col: colOf.get(cid) ?? 0, x: BASE_X, y: BASE_Y,
    };
  });
  const colOrder = [...new Set(boxes.map((b) => b.col))].sort((a, b) => a - b);
  let colX = BASE_X, bottom = 0;
  for (const col of colOrder) {
    const inCol = boxes.filter((b) => b.col === col);
    let y = BASE_Y;
    for (const b of inCol) { b.x = colX; b.y = y; bottom = Math.max(bottom, y - ZONE_HEAD + b.maxH + ZONE_PAD); y += b.maxH + ZONE_PAD + ZONE_GAP; }
    colX += Math.max(460, ...inCol.map((b) => b.zoneW)) + COL_GAP;
  }
  const worldW = colX - COL_GAP + 48, worldH = bottom + 52;

  // Approximate coordinates for static SSR fallback wires; live browser camera re-anchors precisely from DOM rects.
  const approxPos = new Map<string, { x: number; y: number; w: number; h: number }>();
  const chassisEls: string[] = [], zoneEls: string[] = [];
  for (const b of boxes) {
    b.waves.forEach((wave, wIdx) => {
      const x = b.x + wIdx * X_WAVE_STEP;
      const list = (b.byWave.get(wave) ?? []).sort((p, q) => (streamOrder.get(p.streamId) ?? 99) - (streamOrder.get(q.streamId) ?? 99) || p.id.localeCompare(q.id));
      const done = list.filter((r) => r.state === 'merged').length;
      const rawSlot = b.plan?.wave_slots?.[String(wave)];
      const slotObj = typeof rawSlot === 'string' ? { label: rawSlot, summary: '', slot_id: '' } : (rawSlot ?? {});
      const titleText = (slotObj.label || `波次 ${wave}`).replace(/^W\d+\s*[·\-:]?\s*/i, '');
      const slotName = slotObj.slot_id ? (SLOT_SHORT[slotObj.slot_id] ?? slotObj.slot_id) : '';
      const key = waveKeyOf(b.cid, wave);
      const cards = list.map((r, i) => {
        const isOpen = expanded.has(r.id);
        approxPos.set(r.id, { x: x + 11, y: b.y + 96 + i * 86, w: CHASSIS_W - 22, h: 74 });
        const detail = isOpen && opts.detailOf ? opts.detailOf(r) : '';
        return warTileHTML(r, streamName.get(r.streamId) ?? r.streamId, streamOrder.get(r.streamId) ?? 0, downstreamOf.get(r.id) ?? [], lang, isOpen, opts.flashId === r.id, detail, key);
      }).join('');
      const focusCls = b.status === 'executing' && wave === b.activeWave ? ' wave-focus' : '';
      chassisEls.push(`<section class="wave-chassis${focusCls}" data-wave-key="${esc(key)}" data-cid="${esc(b.cid)}" data-wx="${x}" data-wy="${b.y}" style="left:${x}px;top:${b.y}px;width:${CHASSIS_W}px"><header class="chassis-cap" data-wave-key="${esc(key)}"><div class="cc-top"><span class="cc-wave-num">${esc(waveTitleCn(wave, lang))}</span><span class="cc-title" title="${esc(titleText)}">${esc(titleText)}</span><span class="cc-count">${done}/${list.length}</span></div>${slotObj.summary ? `<div class="cc-summary">${clean(slotObj.summary)}</div>` : ''}${slotName ? `<div class="cc-foot"><span class="tactic-pill">◆ ${esc(slotName)}</span></div>` : ''}</header><div class="chassis-well">${cards}</div></section>`);
    });
    const stBadge = b.status === 'completed'
      ? '<span class="pill-tag ok">✓ 已通关</span>'
      : b.status === 'executing' ? '<span class="pill-tag warn">● 激战推进中</span>' : '<span class="pill-tag rev">◆ 编排待出征</span>';
    zoneEls.push(`<div class="camp-zone-box ${b.status === 'executing' ? 'zone-exec' : b.status === 'planning' ? 'zone-plan' : ''}" data-cid="${esc(b.cid)}" data-col="${b.col}" data-zx="${b.x - 20}" data-zy="${b.y - ZONE_HEAD}" style="left:${b.x - 20}px;top:${b.y - ZONE_HEAD}px;width:${b.zoneW}px;height:${b.maxH + ZONE_PAD}px"><div class="cz-hdr"><div class="cz-title"><span class="plan-layer-tag">PLAN</span>${stBadge}<span>${esc(b.title)} (${b.merged}/${b.rows.length})</span></div><span class="cz-goal" title="${esc(b.goal)}">${clean(b.goal)}</span><button type="button" class="plan-md-chip" data-act="plan-doc" data-cid="${esc(b.cid)}">📄 计划书</button></div></div>`);
  }
  const selectedCamp = opts.campaignId ?? null;
  const switchBar = multi
    ? `<div class="camp-switch" role="group" aria-label="${lang === 'zh' ? '战役快切与悬停聚光' : 'Campaign focus'}"><button type="button" class="ov-chip camp-chip" data-act="camp-all" aria-pressed="${selectedCamp === null}">${lang === 'zh' ? '全部活跃战役' : 'All active'}</button>${boxes.map((b) => `<button type="button" class="ov-chip camp-chip" data-act="camp-pick" data-cid="${esc(b.cid)}" data-hover-campaign="${esc(b.cid)}" aria-pressed="${selectedCamp === b.cid}">${esc(b.cid || (lang === 'zh' ? '无归属在途' : 'Unassigned'))} ${b.merged}/${b.rows.length}</button>`).join('')}</div>`
    : '';

  const byId = new Map(kept.map((r) => [r.id, r]));
  const ssrEdges: string[] = [];
  for (const r of kept) {
    const to = approxPos.get(r.id);
    if (!to) continue;
    for (const depId of new Set(r.dependsOn)) {
      const from = approxPos.get(depId);
      if (!from || depId === r.id) continue;
      const up = byId.get(depId);
      const x1 = from.x + from.w, y1 = from.y + from.h / 2;
      const x2 = to.x, y2 = to.y + to.h / 2;
      const dx = Math.max(48, (x2 - x1) * 0.48);
      const tone = up?.state === 'merged' ? 'done' : (HOLD.has(r.state) || r.state === 'failed') ? 'alert' : 'idle';
      const hi = expanded.has(depId) || expanded.has(r.id) ? ' wire-hi' : '';
      ssrEdges.push(`<path class="pan-wire dep ${tone}${hi}" data-from="${esc(depId)}" data-to="${esc(r.id)}" d="M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}"/>`);
    }
  }

  const stage = kept.length
    ? `<div class="pan-stage" data-w="${worldW}" data-h="${worldH}" style="width:${worldW}px;height:${worldH}px">${zoneEls.join('')}<svg class="conduit-svg pan-wires" width="${worldW}" height="${worldH}" viewBox="0 0 ${worldW} ${worldH}" aria-hidden="true">${ssrEdges.join('')}</svg><div class="lanes-layer">${chassisEls.join('')}</div></div>`
    : `<p class="empty pan-empty-msg">${lang === 'zh' ? '暂无票据，立项发波后将在此呈现 V16 波次沙盘。' : 'No tickets yet.'}</p>`;

  const hud = kept.length
    ? `<div class="cam-ctrl pan-hud" role="toolbar" aria-label="${lang === 'zh' ? '沙盘镜头控制' : 'Canvas controls'}"><button type="button" class="cam-b" data-act="pan-fit" title="${lang === 'zh' ? '全览全部波次' : 'Fit all'}">${lang === 'zh' ? '全览适应' : 'Fit'}</button><button type="button" class="cam-b" data-act="pan-focus-active" title="${lang === 'zh' ? '聚焦活跃波次' : 'Focus active wave'}">${lang === 'zh' ? '聚焦活跃波' : 'Active'}</button><button type="button" class="cam-b" data-act="pan-zoom-out" aria-label="缩小">－</button><button type="button" class="cam-b pan-zoom-pct" data-act="pan-zoom-100" title="恢复 100%">72%</button><button type="button" class="cam-b" data-act="pan-zoom-in" aria-label="放大">＋</button></div>`
    : '';
  return `<section class="panorama">${switchBar}<div class="pan-viewport" tabindex="0" role="region" aria-label="${lang === 'zh' ? 'V16 自由波次沙盘' : 'V16 Wave Sandbox'}">${stage}</div>${hud}<footer class="pan-foot">${lang === 'zh' ? '自由拖拽平移 · 滚轮缩放 · 悬停高亮完整依赖链 · 点击卡片原地展开' : 'Drag to pan · Scroll to zoom · Hover highlights dependency chain · Click to expand'} · Plan → Stream → Wave → Ticket</footer></section>`;
}

export function createPanorama() {
  let viewport: HTMLElement | null = null, stage: HTMLElement | null = null, pctEl: HTMLElement | null = null, ac: AbortController | null = null;
  let panX = 20, panY = 16, zoom = 0.72, fitted = true, positioned = false;
  let drag: { id: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean } | null = null;
  let suppressClickUntil = 0;
  let activeLineage: Set<string> = new Set();
  let activeWaveKey: string | null = null;

  const bounded = (z: number) => Math.max(0.38, Math.min(1.5, z));
  const paint = (smooth = false) => {
    if (!stage) return;
    stage.classList.toggle('pan-ease', smooth);
    stage.style.transform = `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0) scale(${zoom.toFixed(3)})`;
    if (pctEl) pctEl.textContent = `${Math.round(zoom * 100)}%`;
  };
  const stageSize = () => ({
    w: Number(stage?.dataset.w) || stage?.offsetWidth || 1400,
    h: Number(stage?.dataset.h) || stage?.offsetHeight || 680,
  });

  const syncWires = () => {
    if (!stage || typeof stage.querySelector !== 'function') return;
    const svg = stage.querySelector<SVGSVGElement>('.conduit-svg');
    // 必须遍历全部战役外框（绝不用单数 querySelector）：多框同列时按机箱实际高度自上而下累加并下推。
    const zones = [...stage.querySelectorAll<HTMLElement>('.camp-zone-box')];
    const chassisList = [...stage.querySelectorAll<HTMLElement>('.wave-chassis')];
    const coords = new Map<string, { leftX: number; rightX: number; centerY: number; state: string; wave: string; stream: string }>();
    const depsMap = new Map<string, string[]>();
    const cols = new Map<number, HTMLElement[]>();
    for (const z of zones) { const c = Number(z.dataset.col) || 0, list = cols.get(c); if (list) list.push(z); else cols.set(c, [z]); }
    let bottom = 0;
    for (const [, list] of [...cols.entries()].sort((a, b) => a[0] - b[0])) {
      let y = BASE_Y;
      for (const z of list) {
        const cid = z.dataset.cid ?? '', boxes = chassisList.filter((ch) => (ch.dataset.cid ?? '') === cid);
        const zoneTop = y - ZONE_HEAD;
        z.style.top = `${zoneTop}px`;
        z.dataset.zy = String(zoneTop);
        let maxH = 260;
        for (const ch of boxes) { ch.style.top = `${y}px`; ch.dataset.wy = String(y); maxH = Math.max(maxH, ch.offsetHeight || 260); }
        z.style.height = `${maxH + ZONE_PAD}px`;
        bottom = Math.max(bottom, zoneTop + maxH + ZONE_PAD);
        y = zoneTop + maxH + ZONE_PAD + ZONE_GAP;
      }
    }

    for (const ch of chassisList) {
      const wx = Number(ch.dataset.wx) || ch.offsetLeft;
      const wy = Number(ch.dataset.wy) || ch.offsetTop;
      for (const tile of ch.querySelectorAll<HTMLElement>('.war-tile[data-card-id]')) {
        const id = tile.dataset.cardId!;
        const well = tile.parentElement;
        const relTop = tile.offsetParent === ch ? tile.offsetTop : ((well ? well.offsetTop : 0) + tile.offsetTop);
        const relLeft = tile.offsetParent === ch ? tile.offsetLeft : ((well ? well.offsetLeft : 0) + tile.offsetLeft);
        const w = tile.offsetWidth || (CHASSIS_W - 22);
        const h = tile.offsetHeight || 74;
        coords.set(id, {
          leftX: wx + relLeft,
          rightX: wx + relLeft + w,
          centerY: wy + relTop + Math.min(37, h * 0.5),
          state: tile.classList.contains('anim-merged') ? 'merged' : tile.classList.contains('anim-gate') ? 'alert' : tile.classList.contains('anim-reviewing') ? 'review' : (tile.classList.contains('anim-coding-local') || tile.classList.contains('anim-coding-remote')) ? 'live' : 'idle',
          wave: tile.dataset.wave || '',
          stream: tile.dataset.stream || '',
        });
        const deps = (tile.dataset.deps || '').split(',').map((d) => d.trim()).filter(Boolean);
        depsMap.set(id, deps);
      }
    }
    const worldH = Math.max(Number(stage.dataset.h) || 320, bottom + 52);
    stage.style.height = `${worldH}px`;
    if (!svg) return;
    svg.setAttribute('height', String(worldH));
    svg.setAttribute('viewBox', `0 0 ${Number(stage.dataset.w) || 1400} ${worldH}`);

    const hasFocus = activeLineage.size > 0;
    const paths: string[] = [];
    for (const [toId, deps] of depsMap.entries()) {
      const to = coords.get(toId);
      if (!to) continue;
      for (const fromId of deps) {
        const from = coords.get(fromId);
        if (!from || fromId === toId) continue;
        const hi = hasFocus && activeLineage.has(fromId) && activeLineage.has(toId);
        const dim = hasFocus && !hi;
        const cross = from.stream !== to.stream;
        const x1 = from.rightX, y1 = from.centerY, x2 = to.leftX, y2 = to.centerY;
        const dx = Math.max(46, Math.abs(x2 - x1) * 0.48);
        const d = x2 >= x1 + 8
          ? `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`
          : `M${x1},${y1} C${Math.max(x1, to.rightX) + 34},${y1} ${Math.max(x1, to.rightX) + 34},${y2} ${to.rightX},${y2}`;
        const cls = `pan-wire dep ${from.state === 'merged' ? 'done' : to.state}${cross ? ' cross' : ''}${hi ? ' wire-hi' : dim ? ' wire-dim' : ''}`;
        paths.push(`<path class="${cls}" data-from="${esc(fromId)}" data-to="${esc(toId)}" d="${d}"/>`);
      }
    }
    svg.innerHTML = paths.join('');
  };

  const fit = (smooth = false) => {
    if (!viewport || !stage || !viewport.clientWidth) return;
    syncWires();
    const { w } = stageSize();
    const h = stage.offsetHeight || stageSize().h;
    const fitW = Math.max(1, viewport.clientWidth - 48) / w;
    const fitH = Math.max(1, viewport.clientHeight - 36) / h;
    zoom = bounded(Math.max(0.46, Math.min(0.96, fitW, fitH)));
    panX = Math.max(12, (viewport.clientWidth - 22 - w * zoom) / 2);
    panY = Math.max(12, (viewport.clientHeight - h * zoom) / 2);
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
    zoom = 1; panX = 20; panY = 16; fitted = false; paint(true);
  };

  const focusBox = (x: number, y: number, w: number, h: number, minZoom = 0.82) => {
    if (!viewport || !stage) return;
    const vw = viewport.clientWidth || 900, vh = viewport.clientHeight || 620;
    zoom = bounded(Math.max(minZoom, Math.min(1.02, zoom)));
    panX = vw * 0.5 - (x + w / 2) * zoom;
    panY = vh * 0.44 - (y + Math.min(h, 240) / 2) * zoom;
    fitted = false;
    paint(true);
  };

  const focusActiveWave = () => {
    if (!stage) return;
    const target = stage.querySelector<HTMLElement>('.wave-chassis.wave-focus')
      ?? stage.querySelector<HTMLElement>('.wave-chassis:last-of-type')
      ?? stage.querySelector<HTMLElement>('.wave-chassis');
    if (!target) { fit(true); return; }
    focusBox(Number(target.dataset.wx) || target.offsetLeft, Number(target.dataset.wy) || target.offsetTop, target.offsetWidth || CHASSIS_W, target.offsetHeight || 320, 0.84);
  };

  const focusTicket = (tid: string) => {
    if (!stage) return;
    const tile = stage.querySelector<HTMLElement>(`.war-tile[data-card-id="${CSS.escape(tid)}"]`);
    const ch = tile?.closest<HTMLElement>('.wave-chassis');
    if (!tile || !ch) return;
    const wx = Number(ch.dataset.wx) || ch.offsetLeft;
    const wy = Number(ch.dataset.wy) || ch.offsetTop;
    const well = tile.parentElement;
    const tx = wx + (tile.offsetParent === ch ? tile.offsetLeft : ((well ? well.offsetLeft : 0) + tile.offsetLeft));
    const ty = wy + (tile.offsetParent === ch ? tile.offsetTop : ((well ? well.offsetTop : 0) + tile.offsetTop));
    focusBox(tx, ty, tile.offsetWidth || CHASSIS_W, tile.offsetHeight || 120, 0.86);
    tile.classList.remove('flash-target');
    void tile.offsetWidth;
    tile.classList.add('flash-target');
  };

  const applyLineage = (ids: Set<string>, waveKey: string | null) => {
    activeLineage = ids;
    activeWaveKey = waveKey;
    const active = ids.size > 0;
    if (typeof document !== 'undefined') document.body?.classList.toggle('hovering-deps', active);
    if (!stage || typeof stage.querySelectorAll !== 'function') return;
    for (const tile of stage.querySelectorAll<HTMLElement>('.war-tile[data-card-id]')) {
      tile.classList.toggle('dep-related', ids.has(tile.dataset.cardId!));
    }
    for (const ch of stage.querySelectorAll<HTMLElement>('.wave-chassis[data-wave-key]')) {
      ch.classList.toggle('wave-linked', Boolean(waveKey && ch.dataset.waveKey === waveKey));
    }
    syncWires();
  };

  const highlightDeps = (tid: string | null) => {
    if (!tid || !stage) { applyLineage(new Set(), null); return; }
    const depsOf = new Map<string, string[]>();
    const revOf = new Map<string, string[]>();
    let targetWave: string | null = null;
    for (const tile of stage.querySelectorAll<HTMLElement>('.war-tile[data-card-id]')) {
      const id = tile.dataset.cardId!;
      if (id === tid) targetWave = tile.dataset.wave || null;
      const deps = (tile.dataset.deps || '').split(',').map((d) => d.trim()).filter(Boolean);
      depsOf.set(id, deps);
      for (const d of deps) {
        const list = revOf.get(d) ?? [];
        list.push(id);
        revOf.set(d, list);
      }
    }
    // Walk full transitive ancestors and descendants so the entire dependency chain glows cleanly.
    const chain = new Set<string>([tid]);
    const walk = (adj: Map<string, string[]>) => {
      const q = [tid];
      while (q.length) {
        const cur = q.shift()!;
        for (const nxt of adj.get(cur) ?? []) if (!chain.has(nxt)) { chain.add(nxt); q.push(nxt); }
      }
    };
    walk(depsOf);
    walk(revOf);
    applyLineage(chain, targetWave);
  };

  const highlightCampaign = (cid: string | null) => {
    if (!cid || !stage) { applyLineage(new Set(), null); return; }
    const ids = new Set<string>();
    for (const tile of stage.querySelectorAll<HTMLElement>('.war-tile[data-card-id]')) {
      if ((tile.closest<HTMLElement>('.wave-chassis')?.dataset.cid ?? '') === cid) ids.add(tile.dataset.cardId!);
    }
    applyLineage(ids, null);
  };

  const focusCampaign = (cid: string | null) => {
    if (!stage) return;
    const zone = cid ? stage.querySelector<HTMLElement>(`.camp-zone-box[data-cid="${CSS.escape(cid)}"]`) : null;
    if (!zone) { fit(true); return; }
    focusBox(Number(zone.dataset.zx) || zone.offsetLeft, Number(zone.dataset.zy) || zone.offsetTop, zone.offsetWidth || 620, zone.offsetHeight || 320, 0.8);
  };

  const highlightStream = (streamId: string | null) => {
    if (!streamId || !stage) { applyLineage(new Set(), null); return; }
    const ids = new Set<string>();
    for (const tile of stage.querySelectorAll<HTMLElement>('.war-tile[data-card-id]')) {
      if (tile.dataset.stream === streamId) ids.add(tile.dataset.cardId!);
    }
    applyLineage(ids, null);
  };

  const size = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (fitted) fit(); else syncWires(); }) : null;
  return {
    reset() { fitted = true; positioned = false; },
    mount(el: HTMLElement | null) {
      const nextStage = el?.querySelector<HTMLElement>('.pan-stage') ?? null;
      pctEl = el?.parentElement?.querySelector<HTMLElement>('.pan-zoom-pct') ?? null;
      if (el === viewport && stage === nextStage) { syncWires(); return; }
      ac?.abort(); ac = new AbortController();
      size?.disconnect();
      viewport = el;
      stage = nextStage;
      drag = null;
      if (!viewport || !stage) { applyLineage(new Set(), null); return; }
      if (fitted || !positioned) fit(); else { syncWires(); paint(); }
      size?.observe(viewport);
      viewport.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || drag || (e.target instanceof Element && e.target.closest('button'))) return;
        drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false };
      }, { signal: ac.signal });
      viewport.addEventListener('pointermove', (e) => {
        if (drag?.id !== e.pointerId) return;
        const dx = e.clientX - drag.lastX, dy = e.clientY - drag.lastY;
        if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 5) {
          drag.moved = true;
          try { viewport?.setPointerCapture(e.pointerId); } catch {}
          viewport?.classList.add('pan-dragging');
        }
        if (!drag.moved) return;
        panX += dx; panY += dy;
        drag.lastX = e.clientX; drag.lastY = e.clientY;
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
    focusActiveWave,
    focusTicket,
    highlightDeps,
    highlightStream,
    highlightCampaign,
    focusCampaign,
    syncWires,
  };
}
