import { redactSecrets } from './env.ts';
import { clipUtf8 } from './workspace.ts';

/**
 * Milestone notification cursor for PreInvocation (notify_mode = "milestone").
 *
 * The cursor is stored inside the per-conversation hook cursor JSON, so every window keeps its own
 * `notified_*` sets: what window A was told never silences window B. Only structured anchors are read
 * (card ids, `[failed]` rows, `波次` progress, `<code> <ticket>` bulletin lines) — never the version stamp,
 * never the content hash, never bulletin prose. A bumping `hufu:v=` is not a signal.
 *
 * STATE.md is a folded display (four cards, three failed tickets, four bulletin lines, a 120-char wave
 * line), so its writer files the complete board facts next to it. The cursor reads those and falls back
 * to the folded anchors only when that file is absent, damaged or older than the document.
 */

export type NotifyCursor = { notified_card_ids?: string[]; notified_milestones?: string[]; notified_failures?: string[] };
export type StateSignals = { cards: string[]; milestones: string[]; failures: string[] };
type SignalKind = keyof StateSignals;
/** Complete board facts filed by writeStateDocument as `.hufu/${FACTS_FILE}`, never cut. `v` is the version of the STATE.md they belong to. */
/** 第四位是战役 id：多活跃战役时波次键按战役隔离，两场 W1 互不串扰。 */
export type BoardFacts = { v: number; cards: string[]; failed: string[]; fuse: string[]; waves: Array<[wave: number, merged: number, total: number, campaign?: string]> };
export const FACTS_FILE = 'signals.json';
/** Room for 200 ids of 96 CJK characters in each list, the most the reader keeps: anything larger is padding and is not parsed. */
export const FACTS_MAX_BYTES = 262144;

export const VER = /<!-- hufu:v=(\d+)(?:\s+campaign=([A-Za-z0-9._-]{1,48}))? -->/;
const ID = String.raw`[^()\s]{1,96}`;
const CARD_RE = new RegExp(String.raw`\[CARD [a-z_]+\] \S+ \((${ID})\)`, 'g');
const FAILED_RE = new RegExp(String.raw`^\s*-\s\[failed\] (${ID})`, 'gm');
const FUSE_RE = new RegExp(String.raw`^\s*-\sfuse (${ID})\s*$`, 'gm');
const WAVE_RE = /\bW(\d+):(\d+)\/(\d+)/g;
const MAX_KEEP = 200;
const EMPTY: StateSignals = { cards: [], milestones: [], failures: [] };

const uniq = (xs: string[]): string[] => [...new Set(xs)];
const waveMilestones = (progress: string, campaign = ''): string[] => {
  const tag = campaign ? `${campaign}:` : '';
  const waves = [...progress.matchAll(WAVE_RE)];
  const done = waves.filter((w) => Number(w[3]) > 0 && Number(w[2]) >= Number(w[3])).map((w) => `wave:${tag}W${w[1]}`);
  // A wave list clipped by the STATE.md line budget cannot prove that the campaign is finished.
  const whole = [...progress.matchAll(/\bW\d+:/g)].length === waves.length;
  return done.length && whole && done.length === waves.length ? [...done, `campaign:${tag}done`] : done;
};
const CAMPAIGN_TAG_RE = /战役 ([A-Za-z0-9._-]{1,48})[:：]/;

/** Structured facts currently shown on STATE.md. Free text (titles, bulletin prose) is never parsed. */
export function readStateSignals(text: string): StateSignals {
  if (!text) return { ...EMPTY };
  const cards = uniq([...text.matchAll(CARD_RE)].map((m) => m[1]!));
  const failures = new Set<string>();
  for (const m of text.matchAll(FAILED_RE)) failures.add(`failed:${m[1]}`);
  for (const m of text.matchAll(FUSE_RE)) failures.add(`fuse:${m[1]}`);
  // 每条带波次的行各自结算：多活跃战役时每场战役一行，带战役标签的波次键不会与另一场混淆。
  const milestones: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf('波次:');
    if (at < 0) continue;
    milestones.push(...waveMilestones(line.slice(at + 3), line.match(CAMPAIGN_TAG_RE)?.[1] ?? ''));
  }
  return { cards, milestones, failures: [...failures] };
}

const ID_ONLY = new RegExp(String.raw`^${ID}$`);
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const list = (xs: unknown): unknown[] | null => (Array.isArray(xs) ? xs : null);
const waveOk = (w: unknown): w is BoardFacts['waves'][number] => Array.isArray(w) && (w.length === 3 || (w.length === 4 && typeof w[3] === 'string')) && w.slice(0, 3).every(count);
/** Ids only — redacted like the document text, capped so a padded file can neither smuggle prose nor grow the cursor. */
const ids = (xs: unknown[]): string[] => xs.flatMap((x) => {
  if (typeof x !== 'string') return [];
  const id = redactSecrets(x).text;
  return ID_ONLY.test(id) ? [id] : [];
}).slice(0, MAX_KEEP);

/**
 * Reads the facts filed next to STATE.md. Null when absent, oversized, malformed, or older than the
 * document it claims to complete (a hook may land between the two writes), so the caller then goes
 * with what the folded document shows. A single bad entry is dropped, never fatal.
 */
function readBoardFacts(raw: { buf: Buffer; size: number } | null, stateVersion: number): BoardFacts | null {
  if (!raw || raw.size > FACTS_MAX_BYTES) return null;
  try {
    const o = JSON.parse(raw.buf.toString('utf8')) as Record<string, unknown>;
    const cards = list(o.cards), failed = list(o.failed), fuse = list(o.fuse), waves = list(o.waves);
    if (!count(o.v) || !cards || !failed || !fuse || !waves || o.v < stateVersion) return null;
    return { v: o.v, cards: ids(cards), failed: ids(failed), fuse: ids(fuse), waves: waves.filter(waveOk).slice(0, MAX_KEEP) };
  } catch { return null; }
}

/** The same signals off the complete facts: every open card, every failed track, every fuse row of the whole bulletin, every wave. */
const factsSignals = (f: BoardFacts): StateSignals => {
  const failures = new Set([...f.failed.map((id) => `failed:${id}`), ...f.fuse.map((id) => `fuse:${id}`)]);
  const byCampaign = new Map<string, string[]>();
  for (const [w, m, t, campaign] of f.waves) byCampaign.set(campaign ?? '', [...(byCampaign.get(campaign ?? '') ?? []), `W${w}:${m}/${t}`]);
  return { cards: uniq(f.cards), milestones: [...byCampaign].flatMap(([campaign, list]) => waveMilestones(list.join(' '), campaign)), failures: [...failures] };
};

const FINISHED = new Set(['merged', 'stopped']);
/** The tickets a board track stands for: its active ticket plus the earlier tickets folded into its history. */
type TrackStates = { active_id: string; state: string; campaign_id?: string | null; history?: Array<{ id: string; state: string }> };
/**
 * Which tickets' failures and circuit breaks still count as open. A merged or stopped ticket's old
 * `quota_freeze` / fuse rows are history: they never raise an alarm for the campaign that follows it.
 * With a campaign plan (`ticket_ids` non-empty) only its tickets count; without one every open ticket does.
 */
export function openFailureScope(tracks: readonly TrackStates[], plan: { ticket_ids?: unknown } | null | undefined, rosters?: ReadonlyMap<string, ReadonlySet<string> | null>): (id: string) => boolean {
  const stateOf = new Map<string, string>(), campaignOf = new Map<string, string | null>();
  for (const t of tracks) {
    stateOf.set(t.active_id, t.state);
    campaignOf.set(t.active_id, t.campaign_id ?? null);
    for (const h of t.history ?? []) { stateOf.set(h.id, h.state); campaignOf.set(h.id, t.campaign_id ?? null); }
  }
  const ids = plan?.ticket_ids, scope = Array.isArray(ids) && ids.length ? new Set(ids.filter((id): id is string => typeof id === 'string')) : null;
  return (id) => {
    if (FINISHED.has(stateOf.get(id) ?? '')) return false;
    if (!rosters) return !scope || scope.has(id);
    // 多战役：每张票只对所属战役的名单负责；未划入任何战役的孤儿票不受名单约束。
    const roster = rosters.get(campaignOf.get(id) ?? '');
    return roster == null || roster.has(id);
  };
}

/** What the cursor reads: the complete facts when they are usable, otherwise only what the folded document shows. */
export function completeSignals(raw: { buf: Buffer; size: number } | null, shown: StateSignals, stateVersion: number): StateSignals {
  const facts = readBoardFacts(raw, stateVersion);
  return facts ? factsSignals(facts) : shown;
}

/**
 * What a seed (SessionStart, a compaction re-anchor) counts as already told. The injected document is
 * folded: a card or failure it does not show is still news on the next call, while waves finished before
 * this window existed are history whatever its wave line clipped.
 */
export const seedSignals = (shown: StateSignals, full: StateSignals): StateSignals => ({ cards: shown.cards, failures: shown.failures, milestones: full.milestones });

const known = (prev: unknown): string[] => (Array.isArray(prev) ? prev.filter((k): k is string => typeof k === 'string' && k.length <= 128) : []).slice(-MAX_KEEP);

/**
 * Moves the cursor onto the signals currently on STATE.md and returns what is new to this window.
 * Each signal notifies once and re-arms only after it leaves STATE.md, so a re-opened card or a
 * ticket that recovers and fails again can notify again.
 * - `delta`: regular PreInvocation.
 * - `first`: this window has no cursor yet (no SessionStart): open cards and failures are news, finished waves are history.
 * - `seed`: SessionStart injects the whole document, so everything on it counts as already told.
 */
export function advanceNotify(cur: NotifyCursor, signals: StateSignals, phase: 'delta' | 'first' | 'seed' = 'delta'): StateSignals {
  const prev: Record<SignalKind, Set<string>> = {
    cards: new Set(known(cur.notified_card_ids)), failures: new Set(known(cur.notified_failures)), milestones: new Set(known(cur.notified_milestones)),
  };
  const fresh = (kind: SignalKind, muted: boolean): string[] => (muted ? [] : signals[kind].filter((key) => !prev[kind].has(key)));
  const delta = {
    cards: fresh('cards', phase === 'seed'), failures: fresh('failures', phase === 'seed'), milestones: fresh('milestones', phase !== 'delta'),
  };
  cur.notified_card_ids = signals.cards.slice(-MAX_KEEP);
  cur.notified_failures = signals.failures.slice(-MAX_KEEP);
  cur.notified_milestones = signals.milestones.slice(-MAX_KEEP);
  return delta;
}

const clip = (ids: string[], show = 3): string => `${ids.slice(0, show).join(', ')}${ids.length > show ? ` …+${ids.length - show}` : ''}`;
const failureLabel = (key: string): string => (key.startsWith('fuse:') ? `${key.slice(5)}(熔断)` : key.replace(/^failed:/, ''));
const milestoneLabel = (key: string): string => (key === 'campaign:done' ? '战役终局' : key.replace(/^wave:/, ''));

/** One compact push: a header plus at most three id-only lines. Empty when nothing new happened. */
export function renderMilestoneNotice(delta: StateSignals): string {
  const parts = [
    delta.cards.length ? `待拍板 +${delta.cards.length}：${clip(delta.cards)}` : '',
    delta.failures.length ? `失败/熔断 ${delta.failures.length}：${clip(delta.failures.map(failureLabel))}` : '',
    delta.milestones.length ? `整波完成：${clip(delta.milestones.map(milestoneLabel))}` : '',
  ].filter(Boolean);
  return parts.length ? `【虎符 · 里程碑】详情见 hufu_board_summary({ compact: true })\n${parts.map((p) => `- ${p}`).join('\n')}` : '';
}

/** notify_mode = "verbose": the legacy compact delta (first summary line, Latest Bulletin section) of STATE.md. */
export function bulletinDelta(text: string): string {
  const lines = text.split(/\r?\n/), picked: string[] = [];
  const start = lines.findIndex((line) => line.trim() === '## Latest Bulletin');
  const first = lines.findIndex((line) => { const t = line.trim(); return t.length > 0 && !VER.test(t); });
  if (first >= 0 && (start < 0 || first < start)) {
    picked.push(lines[first]!);
    for (let i = first + 1; i < lines.length; i++) {
      const t = lines[i]!.trim();
      if (!t) continue;
      if (t.startsWith('- ')) picked.push(lines[i]!);
      break;
    }
  }
  if (start >= 0) {
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) if (lines[i]!.startsWith('## ')) { end = i; break; }
    picked.push(lines.slice(start, end).join('\n').trimEnd());
  }
  return clipUtf8(Buffer.from(start >= 0 && picked.length > 0 ? picked.join('\n') : text, 'utf8'));
}
