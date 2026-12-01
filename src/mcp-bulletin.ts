import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactInlineDiff, redactTicketForView } from './env.ts';
import { redactSecrets } from './hooks.ts';
import type { Ctx, snapshot } from './mcp-snapshot.ts';
import type { HufuStore } from './store.ts';
import type { BulletinEntry, TicketRecord } from './types.ts';
import { isInsideReal } from './workspace.ts';

export const oneLine = (s: string, n = 120) => [...s.replace(/\s+/g, ' ').trim()].slice(0, n).join('');

function bLevel(ev: string, summary: string): BulletinEntry['level'] {
  if ((ev === 'gc' && summary === 'done') || ev === 'gc_self_healed') return 'ok';
  if (ev.includes('fail') || ev.includes('error') || ev === 'fuse' || ev === 'cancel_uncertain' || summary.includes(':fail')) return 'err';
  if (ev === 'merged' || ev === 'reconcile_merge' || ev === 'reconcile_indirect_merge' || ev === 'reconcile_manual' || ev === 'manual_close' || ev === 'ready' || ev === 'impl_done' || ev === 'dep_unlocked' || ev === 'base_synced' || summary.includes(':pass')) return 'ok';
  if (ev === 'dep_wait' || ev === 'quota_freeze' || ev === 'review_void' || ev === 'gate_reject' || ev === 'clean_commit_nudge' || ev === 'base_sync_skip' || ev === 'self_review' || ev.startsWith('gc')) return 'warn';
  return 'info';
}
function payloadSummary(payload: string): string {
  try { const v = JSON.parse(payload) as { summary?: unknown }; return typeof v.summary === 'string' ? v.summary : ''; } catch { return ''; }
}
export const NOISE_LIST = ['alive', 'claim_worktree', 'claim_merge', 'upsert', 'review_bound', 'reconcile_alive', 'route'];
export const REASON_CN: Record<string, string> = {
  clean_commit: '工作树未提交干净或未产生新提交',
  worktree_busy: '工作树忙',
  branch_busy: '目标分支正在合入其他票',
  review_evidence: '等待异族审查完整凭证',
  no_cross_family_reviewer: '缺少非作者家族审查器',
  ci: '等待 CI 门禁通过',
  merge_base: '目标分支已前进，需先同步基准',
  mr_state: '合并请求尚未处于打开状态',
  done: '工作树已清理',
  boot_reconcile: '启动对账重排清理',
};
function cleanSum(raw: string): string {
  return raw
    .replace(/\b[0-9a-f]{40}\b/gi, '')
    .replace(/[`*_]+/g, '')
    .replace(/Reached the maximum number of turns/gi, '已达最大轮次上限')
    .replace(/worker timeout/gi, '执行超时，等待确认')
    .replace(/\s+/g, ' ')
    .trim();
}
function evLabel(ev: string, sum: string): string {
  if (ev === 'impl_done') return '编码完成';
  if (ev === 'review_verdict') return sum.endsWith(':pass') ? '复核通过' : sum.endsWith(':fail') ? '复核打回' : '复核提问';
  if (ev === 'ready') return '待合入';
  if (ev === 'merged') return '已合入';
  if (ev === 'gc') return sum === 'done' ? '已清理' : '清理提醒';
  if (ev === 'start_fail') return '执行受阻';
  if (ev === 'cancel_uncertain') return '停止待确认';
  if (ev === 'quota_freeze') return '限流冷却';
  if (ev === 'ask') return '待拍板';
  if (ev === 'decide_card') return '已解卡';
  if (ev === 'dep_unlocked') return '依赖解锁';
  if (ev === 'base_synced') return '基线已同步';
  if (ev === 'base_sync_skip') return '基线同步跳过';
  if (ev === 'dep_wait') return '等待前置';
  if (ev === 'append') return '追加需求';
  if (ev === 'stop') return '已停止';
  if (ev === 'fuse') return '预算熔断';
  if (ev === 'review_error') return '复核异常';
  if (ev === 'review_void') return '复核作废';
  if (ev === 'gate_reject') return '门禁驳回';
  if (ev === 'clean_commit_nudge') return '自动补提交提醒';
  if (ev === 'retry_impl') return '重试补提交';
  if (ev === 'self_review') return '缺异族审查';
  if (ev === 'auto_merge_skip') return '暂缓合入';
  if (ev === 'auto_gc_skip') return '暂缓清理';
  if (ev === 'reconcile_merge') return '合入对账';
  if (ev === 'reconcile_indirect_merge') return '已间接合入';
  if (ev === 'reconcile_manual') return '手动核销';
  if (ev === 'manual_close') return '人工收口';
  if (ev === 'gc_self_healed') return '清理自愈';
  return ev;
}
function payloadField(payload: string, key: string): string {
  try { const v = (JSON.parse(payload) as Record<string, unknown>)[key]; return typeof v === 'string' ? v : ''; } catch { return ''; }
}
function actorFlow(event: string, summary: string, executor?: string, target?: string): [string, string] {
  if (event === 'impl_done') return [executor || '编码员', '校验与盲审'];
  if (event === 'review_verdict') {
    const reviewer = executor || '盲审官';
    if (summary.endsWith(':ask')) return [reviewer, '指挥官'];
    return [reviewer, summary.endsWith(':pass') ? '合入门禁' : '编码返工'];
  }
  if (event === 'ask') return [executor || '执行器', '指挥官'];
  if (event === 'decide_card') return ['指挥官', '虎符引擎'];
  if (event === 'merged' || event.startsWith('reconcile_')) return ['虎符引擎', target || 'main'];
  return ['虎符引擎', '工作流'];
}
export function bulletinOf(c: Ctx, tickets: TicketRecord[]): BulletinEntry[] {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const picked = c.store.recentAudit(200, NOISE_LIST);
  return picked.map((a) => {
    const t = byId.get(a.ticket_id), d = a.dispatch_id ? c.store.dispatch(a.dispatch_id) : undefined;
    const human = cleanSum(redactSecrets(payloadSummary(a.payload_json)).text);
    const rawFull = cleanSum(redactSecrets(payloadField(a.payload_json, 'full_summary')).text || human), label = evLabel(a.event_type, a.summary);
    const safeSum = redactSecrets(a.summary).text;
    const reason = REASON_CN[a.summary] ?? cleanSum(safeSum);
    let fallback = label;
    if (a.event_type === 'start_fail') fallback = `第 ${safeSum} 次执行未完成`;
    else if (a.event_type === 'quota_freeze') fallback = `${safeSum} 触发限流冷却`;
    else if (a.event_type === 'review_verdict') fallback = label;
    else if (a.event_type === 'gc') fallback = a.summary === 'done' ? '工作树已安全清理' : `${label}（${reason || safeSum}）`;
    else if (reason && a.summary !== 'ask' && !reason.includes(':')) fallback = `${label}（${reason}）`;
    const text = oneLine(human || fallback), detail = (rawFull || text).slice(0, 800);
    const [actor_from, actor_to] = actorFlow(a.event_type, a.summary, d?.executor, t?.target_branch);
    return { seq: a.seq, ts: a.created_at, ticket_id: a.ticket_id, title: t?.title || a.ticket_id, label, host: d?.host || t?.host || '', executor: d?.executor || t?.author_family || '', model_version: d?.model_version ?? null, thinking: d?.thinking ?? null, dispatch_id: a.dispatch_id ?? null, role: d?.role ?? null, duration_ms: d?.duration_ms ?? null, input_tokens: d?.input_tokens ?? null, output_tokens: d?.output_tokens ?? null, cache_read_tokens: d?.cache_read_tokens ?? null, wave: t?.wave ?? null, mr_iid: t?.mr_iid ?? null, stream_id: t?.stream_id ?? null, actor_from: redactViewText(actor_from), actor_to: redactViewText(actor_to), level: bLevel(a.event_type, a.summary), text, ...(detail !== text ? { detail } : {}) };
  });
}

const clipBytes = (s: string, max: number): string => {
  const cap = Math.min(max, 2048), b = Buffer.from(s, 'utf8'); if (b.length <= cap) return s;
  let end = cap; while (end > 0 && (b[end]! & 0xc0) === 0x80) end--; return b.subarray(0, end).toString('utf8');
};

function refuseOutside(c: Ctx, p: string, allowMissing = false): void {
  let st: fs.Stats;
  try { st = fs.lstatSync(p); }
  catch (e) {
    if (allowMissing && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  if (st.isSymbolicLink()) throw new Error(`refusing symlink: ${p}`);
  if (!isInsideReal(c.cwd, p)) throw new Error(`refusing path outside workspace: ${p}`);
}
export function writeStateDocument(c: Ctx, readSnapshot: typeof snapshot): void {
  const tmps: string[] = [];
  try {
    const s = readSnapshot(c);
    const dir = path.join(c.cwd, '.hufu');
    const target = path.join(dir, 'STATE.md');
    if (s.tracks.length === 0 && s.cards.length === 0 && s.gc_queue.length === 0 && !s.plan && !s.release && !fs.existsSync(target)) return;
    const rawCid = (s.plan as { campaign_id?: unknown } | null)?.campaign_id;
    const cid = typeof rawCid === 'string' && /^[A-Za-z0-9._-]{1,48}$/.test(rawCid.trim()) ? rawCid.trim() : '';
    const sum = `- 待拍板: ${s.cards.length} | 待合入: ${s.ready.length} | 在飞: ${s.flying.length} | 待清理: ${s.gc_queue.length}`;
    const goal = (s.plan as { goal?: string; milestone?: string } | null)?.goal;
    const ms = (s.plan as { milestone?: string } | null)?.milestone;
    const trMerged = s.tracks.filter((x) => x.state === 'merged').length;
    const trReady = s.tracks.filter((x) => x.state === 'ready_to_merge').length;
    const trHold = s.tracks.filter((x) => x.state === 'waiting_human' || x.state === 'cancel_uncertain').length;
    const trActive = s.tracks.filter((x) => !['merged', 'ready_to_merge', 'waiting_human', 'cancel_uncertain', 'failed', 'stopped'].includes(x.state)).length;
    const wStr = s.waves.map((w) => `W${w.wave}:${w.merged}/${w.total}`).join(' ');
    const headExtra = [
      goal ? oneLine(`- 目标: ${goal}${ms ? ` · ${ms}` : ''}`, 120) : '',
      s.tracks.length ? oneLine(`- 方向: ${s.tracks.length}（已合 ${trMerged} · 待合 ${trReady} · 推进 ${trActive} · 待裁 ${trHold}）${wStr ? `| 波次: ${wStr}` : ''}`, 120) : '',
      s.guard.prior_debt > 0 ? oneLine(`- 前轮欠账: ${s.guard.prior_debt} 项未收口（${s.guard.prior_debt_ids.slice(0, 4).join(', ')}）`, 120) : '',
    ].filter(Boolean);
    const activeTracks = s.tracks.filter((x) => !['merged', 'ready_to_merge', 'failed', 'stopped'].includes(x.state));
    const mid = [...s.cards.slice(0, 4).map((x) => oneLine(`- [CARD ${x.kind}] ${x.ticket_id} (${x.id}): ${x.title}`, 120)), ...s.ready.slice(0, 4).map((r) => oneLine(`- [READY] ${r.id} (${String(r.reviewed_sha ?? '').slice(0, 8)}) ${r.title}`, 120)), ...activeTracks.slice(0, 6).map((f) => oneLine(`- [${f.state}] ${f.active_id} (${f.attempts}轮) ${f.title}`, 120)), ...s.gc_queue.slice(0, 3).map((g) => oneLine(`- [GC ${g.state}] ${g.ticket_id}: ${g.worktree}`, 120))];
    const tail = ['## Latest Bulletin', ...(s.bulletin ?? []).slice(-4).map((b) => oneLine(`- ${b.text}`, 125))];
    const header = cid ? `<!-- hufu:v=${c.stateVersion} campaign=${cid} -->` : `<!-- hufu:v=${c.stateVersion} -->`;
    const pack = () => [header, '# Hufu Live State', sum, ...headExtra, ...mid, ...tail].slice(0, 60);
    let lines = pack();
    while (mid.length && Buffer.byteLength(lines.join('\n') + '\n', 'utf8') > Math.min(c.maxBytes, 2048)) { mid.pop(); lines = pack(); }
    const content = clipBytes(redactSecrets(lines.join('\n') + '\n').text, c.maxBytes);
    fs.mkdirSync(dir, { recursive: true });
    refuseOutside(c, dir);
    refuseOutside(c, target, true);
    c.stateVersion += 1;
    const stamped = content.replace(/hufu:v=\d+/, `hufu:v=${c.stateVersion}`);
    const writeAtomicSafe = (dest: string, data: string) => {
      const tmp = `${dest}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
      const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      tmps.push(tmp);
      try { fs.writeFileSync(fd, data, 'utf8'); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, dest);
    };
    writeAtomicSafe(target, stamped);
    if (cid) {
      const cDir = path.join(dir, 'states');
      fs.mkdirSync(cDir, { recursive: true });
      refuseOutside(c, cDir);
      const cTarget = path.join(cDir, `${cid}.md`);
      refuseOutside(c, cTarget, true);
      writeAtomicSafe(cTarget, stamped);
    }
  } catch (e) { process.stderr.write(`[hufu] STATE.md write err: ${(e as Error).message}\n`); }
  finally { for (const tmp of tmps) { try { fs.rmSync(tmp, { force: true }); } catch { /* already renamed */ } } }
}

const PREVIEW_MAX = 16384;
const PREVIEW_OWNER = /^[0-9a-f]{6,24}$/i;
export function docPreviewRel(doc: unknown, ownerRaw: unknown): string {
  if (doc === 'state') {
    if (ownerRaw !== undefined && ownerRaw !== null && String(ownerRaw).trim() !== '') throw new Error('invalid_owner');
    return '.hufu/STATE.md';
  }
  if (doc !== 'handoff') throw new Error('invalid_doc');
  if (typeof ownerRaw === 'string' && ownerRaw.trim()) {
    const owner = ownerRaw.trim();
    if (!PREVIEW_OWNER.test(owner)) throw new Error('invalid_owner');
    return `.hufu/handoffs/${owner.toLowerCase()}.md`;
  }
  return '.hufu/HANDOFF.md';
}
export function readDocPreview(root: string, rel: string): { text: string; rel: string; truncated: boolean; bytes: number } {
  const file = path.resolve(root, ...rel.split('/'));
  const dir = path.dirname(file);
  if (!isInsideReal(root, dir)) throw new Error('unsafe_path');
  let dst: fs.Stats;
  try { dst = fs.lstatSync(dir); }
  catch (e) { throw (e as NodeJS.ErrnoException).code === 'ENOENT' ? new Error('missing_doc') : new Error('unsafe_path'); }
  if (dst.isSymbolicLink() || !dst.isDirectory() || !isInsideReal(root, dir)) throw new Error('unsafe_path');
  let st: fs.Stats;
  try { st = fs.lstatSync(file); }
  catch (e) { throw (e as NodeJS.ErrnoException).code === 'ENOENT' ? new Error('missing_doc') : new Error('unsafe_path'); }
  if (st.isSymbolicLink() || !st.isFile() || !isInsideReal(root, file)) throw new Error('unsafe_path');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const dst2 = fs.lstatSync(dir);
    if (dst2.isSymbolicLink() || !dst2.isDirectory() || !isInsideReal(root, dir)) throw new Error('unsafe_path');
    if ((dst.ino !== 0 && dst2.ino !== dst.ino) || (dst.dev !== 0 && dst2.dev !== dst.dev)) throw new Error('unsafe_path');
    const fst = fs.fstatSync(fd);
    if (fst.isSymbolicLink() || !fst.isFile() || !isInsideReal(root, file)) throw new Error('unsafe_path');
    if ((st.ino !== 0 && fst.ino !== st.ino) || (st.dev !== 0 && fst.dev !== st.dev)) throw new Error('unsafe_path');
    const buf = Buffer.allocUnsafe(Math.min(fst.size, PREVIEW_MAX));
    const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
    return { text: redactSecrets(buf.subarray(0, n).toString('utf8')).text, rel, truncated: fst.size > PREVIEW_MAX, bytes: fst.size };
  } finally { fs.closeSync(fd); }
}
export const okRes = (data: unknown, text?: string) => ({ content: [{ type: 'text', text: text ?? JSON.stringify(data) }], structuredContent: data });

/** 展示用脱敏：先挡键值口令，再挡独立令牌。不写回存储。 */
export function redactViewText(v: string): string {
  return redactSecrets(redactInlineDiff(v)).text;
}
/** 回包里的票据副本。title、tips、pending_input_json 与 verify_commands 均只在展示层打码，库内保持原样。 */
export function presentTicket<T extends { title?: string; tips?: string | null; pending_input_json?: string; verify_commands?: string[][] }>(ticket: T | null | undefined): T | null | undefined {
  if (!ticket) return ticket;
  const out = { ...redactTicketForView(ticket) };
  if (typeof out.title === 'string') out.title = redactViewText(out.title);
  if (typeof out.tips === 'string') out.tips = redactViewText(out.tips);
  if (typeof out.pending_input_json === 'string') out.pending_input_json = redactJsonText(out.pending_input_json);
  return out;
}
const redactJsonText = (raw: string): string => {
  try {
    const walk = (v: unknown): unknown => typeof v === 'string'
      ? redactViewText(v)
      : Array.isArray(v)
        ? v.map(walk)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, walk(val)]))
          : v;
    return JSON.stringify(walk(JSON.parse(raw)));
  } catch { return redactViewText(raw); }
};
export const redactEvents = (rows: ReturnType<HufuStore['why']>) => rows.map((e) => ({ ...e, summary: redactViewText(e.summary), payload_json: redactJsonText(e.payload_json) }));

const WHY_LABEL: Record<string, string> = {
  upsert: '提交', dep_wait: '等待依赖', dep_unlocked: '依赖已满足', base_synced: '基线已同步', base_sync_skip: '基线同步跳过', impl_done: '编码完成', review_bound: '进入审查',
  review_verdict: '审查结论', review_void: '审查作废', review_group_wait: '等待同组编码', ready: '待合并',
  scope_violation: '越界', verify_failed: '校验失败', quota_freeze: '额度冻结', start_fail: '启动失败',
  append: '追加需求', gate_reject: '门禁拒绝', clean_commit_nudge: '补提交提醒', retry_impl: '重试编码', reconcile_merge: '已核销合入', reconcile_indirect_merge: '间接合入',
  manual_close: '手动收口', decide_card: '卡片裁决', retry_in_place: '原地重试', stop: '停止',
};
/** 审计链的短时间线。已脱敏、只保留最近若干条，并限制总长度。 */
export function formatWhy(events: Array<{ event_type?: string; summary?: string; created_at?: string }>, ticket?: { id?: string; state?: string; title?: string } | null): string {
  const clip = (v: unknown, n: number) => oneLine(redactViewText(typeof v === 'string' ? v : ''), n);
  const id = clip(ticket?.id, 80);
  const state = clip(ticket?.state, 40);
  const title = clip(ticket?.title, 60);
  const head = [id, state ? `[${state}]` : '', title ? `「${title}」` : ''].filter(Boolean).join(' ');
  const recent = events.slice(-10);
  if (!recent.length) return head ? `${head}：尚无审计事件` : '尚无审计事件';
  const bits = recent.map((e) => {
    const type = clip(e.event_type, 40) || 'event';
    const label = WHY_LABEL[type] ?? type;
    const when = typeof e.created_at === 'string' ? (e.created_at.match(/T(\d{2}:\d{2}:\d{2})/)?.[1] ?? '') : '';
    const sum = clip(e.summary, 72);
    const body = sum && sum !== type ? `${label}(${type}): ${sum}` : `${label}(${type})`;
    return when ? `${when} ${body}` : body;
  });
  const omitted = events.length > recent.length ? `（仅最近 ${recent.length} 条）` : '';
  const text = `${head ? `${head}\n` : ''}${bits.join(' → ')}${omitted}`;
  const chars = [...text];
  return chars.length <= 800 ? text : `${chars.slice(0, 799).join('')}…`;
}

export function boardPresentation(c: Ctx, args: Record<string, any>, s: ReturnType<typeof snapshot>) {
  const trMerged = s.tracks.filter((x) => x.state === 'merged').length;
  const trReady = s.tracks.filter((x) => x.state === 'ready_to_merge').length;
  const trHold = s.tracks.filter((x) => x.state === 'waiting_human' || x.state === 'cancel_uncertain').length;
  const trActive = s.tracks.filter((x) => !['merged', 'ready_to_merge', 'waiting_human', 'cancel_uncertain', 'failed', 'stopped'].includes(x.state)).length;
  const goal = (s.plan as { goal?: string } | null)?.goal;
  const cfgSrc = s.config_meta?.sources?.length ? s.config_meta.sources.join('+') : 'default';
  const runnerLabel = c.cfg.runner.command === 'builtin' ? 'builtin' : path.basename(c.cfg.runner.command);
  const safeCfgMeta = s.config_meta ? { sources: s.config_meta.sources, active_profile: s.config_meta.active_profile ?? null, ignored_untrusted: s.config_meta.ignored_untrusted } : undefined;
  const convTag = s.guard?.active_conv ? ` · 会话=${s.guard.active_conv.slice(0, 8)}` : '';
  const brief = [
    `【虎符 · 态势】${s.repo}${s.target_branch ? ` (${s.target_branch})` : ''}${convTag}`,
    goal ? `目标=${oneLine(goal, 80)}` : '',
    `配置=${cfgSrc} · runner=${runnerLabel}(${c.targetHost})`,
    `方向=${s.tracks.length}(已合${trMerged}/待合${trReady}/推进${trActive}/待裁${trHold}), 待拍板=${s.cards.length}, 待清理=${s.gc_queue.length}`,
    s.waves.length ? `波次=${s.waves.map((w) => { const eff = Math.max(0, w.total - (w.stopped ?? 0)); return eff === 0 ? `W${w.wave}:无有效项` : `W${w.wave}:${w.merged}/${eff}`; }).join(' ')}` : '',
    s.cards.length ? `待处理卡=${s.cards.slice(0, 5).map((x) => `${x.id}(${x.ticket_id}:${x.kind})`).join('; ')}` : '',
  ].filter(Boolean).join('\n');
  const { bulletin_total: _bulletinTotal, bulletin_today: _bulletinToday, scorecard_by_host: _scorecardByHost, ...boardSnap } = s;
  const body = args.compact === true ? { workspace_id: s.workspace_id, state_version: s.state_version, repo: s.repo, target_branch: s.target_branch, ...(safeCfgMeta ? { config_meta: safeCfgMeta } : {}), plan: s.plan, release: s.release, waves: s.waves, streams: s.streams, tracks: s.tracks, cards: s.cards, ready: s.ready, flying: s.flying, gc_queue: s.gc_queue, guard: s.guard, auto_merge: s.auto_merge, gc_auto_delete: s.gc_auto_delete } : boardSnap;
  return okRes(body, brief);
}
