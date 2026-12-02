import { clipUtf8 } from './workspace.ts';

/**
 * Milestone notification cursor for PreInvocation (notify_mode = "milestone").
 *
 * The cursor is stored inside the per-conversation hook cursor JSON, so every window keeps its own
 * `notified_*` sets: what window A was told never silences window B. Only structured STATE.md anchors
 * are read (card ids, `[failed]` rows, `波次` progress, `<code> <ticket>` bulletin lines) — never the
 * version stamp, never the content hash, never bulletin prose. A bumping `hufu:v=` is not a signal.
 */

export type NotifyCursor = { notified_card_ids?: string[]; notified_milestones?: string[]; notified_failures?: string[] };
export type StateSignals = { cards: string[]; milestones: string[]; failures: string[] };
type SignalKind = keyof StateSignals;

export const VER = /<!-- hufu:v=(\d+)(?:\s+campaign=([A-Za-z0-9._-]{1,48}))? -->/;
const ID = String.raw`[^()\s]{1,96}`;
const CARD_RE = new RegExp(String.raw`\[CARD [a-z_]+\] \S+ \((${ID})\)`, 'g');
const FAILED_RE = new RegExp(String.raw`^\s*-\s\[failed\] (${ID})`, 'gm');
const FUSE_RE = new RegExp(String.raw`^\s*-\sfuse (${ID})\s*$`, 'gm');
const WAVE_RE = /\bW(\d+):(\d+)\/(\d+)/g;
const MAX_KEEP = 200;
const EMPTY: StateSignals = { cards: [], milestones: [], failures: [] };

const uniq = (xs: string[]): string[] => [...new Set(xs)];

/** Structured facts currently on STATE.md. Free text (titles, bulletin prose) is never parsed. */
export function readStateSignals(text: string): StateSignals {
  if (!text) return { ...EMPTY };
  const cards = uniq([...text.matchAll(CARD_RE)].map((m) => m[1]!));
  const failures = new Set<string>();
  for (const m of text.matchAll(FAILED_RE)) failures.add(`failed:${m[1]}`);
  for (const m of text.matchAll(FUSE_RE)) failures.add(`fuse:${m[1]}`);
  const progress = text.split(/\r?\n/).find((line) => line.startsWith('- 方向:') && line.includes('波次:'))?.split('波次:')[1] ?? '';
  const waves = [...progress.matchAll(WAVE_RE)];
  const done = waves.filter((w) => Number(w[3]) > 0 && Number(w[2]) >= Number(w[3])).map((w) => `wave:W${w[1]}`);
  // A wave list clipped by the STATE.md line budget cannot prove that the campaign is finished.
  const whole = [...progress.matchAll(/\bW\d+:/g)].length === waves.length;
  return { cards, milestones: done.length && whole && done.length === waves.length ? [...done, 'campaign:done'] : done, failures: [...failures] };
}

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
