import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HANDOFF, loadConfig } from './config.ts';
import { redactSecrets } from './env.ts';
import { bindSessionHealthReader, formatHandoffIndex, inspectHandoff, maybeHandoffPrompt, readFencedHandoff, shortConv, syncHandoffMtime } from './handoff.ts';
import { FACTS_FILE, FACTS_MAX_BYTES, VER, advanceNotify, bulletinDelta, completeSignals, readStateSignals, renderMilestoneNotice, seedSignals, type NotifyCursor } from './hooks-notify.ts';
import type { HandoffConfig, HufuConfig, NotifyMode } from './types.ts';
import { runWatch } from './watch.ts';
import { clipUtf8, inspectSafeFile, isInsideReal, isSelfPluginDir, recordRecentWorkspace, resolveWorkspace } from './workspace.ts';

export { clipUtf8, inspectHandoff };

const MAX = 2048, WARN = 2 * 1024 * 1024, MAX_SCAN_TAIL = 262144, MAX_SCAN_DELTA = 4 * 1024 * 1024;
const NOTE = '\n…[已截断：STATE.md 超过 2KB]';
const RESUME_RE = /^\s*(?:接棒(?:\s+([0-9a-f]{6,24}))?|resume\s+handoff(?:\s+([0-9a-f]{6,24}))?)(?:$|[\s\p{P}])/iu;

type LongJsonState = {
  t?: string; sub?: string; src?: string; inp?: number; cache?: number;
  key?: string; inVal?: boolean; num?: string; inStr?: boolean; esc?: boolean; depth: number; buf?: number[]; drop?: boolean;
};
type Cursor = NotifyCursor & {
  version: number; hash: string; tx_bytes?: number; scan_offset?: number; long_state?: LongJsonState;
  pending_reanchor?: boolean; compactions?: number; reanchors?: number; last_reanchor_at?: string | null;
  last_compaction_tx_bytes?: number;
  user_turns?: number; last_user_hash?: string; context_tokens?: number | null;
  compact_samples?: number[];
  last_checkpoint_turn?: number; handoff_mtime_ms?: number; last_handoff_turn?: number; last_handoff_tx_bytes?: number;
  last_prompt_turn?: number; last_prompt_tx_bytes?: number; consecutive_unwritten?: number;
  pending_warn?: boolean; warned_tx?: boolean; warned_comp?: number; warned_ratio?: boolean;
};

type HookBody = {
  hookEventName?: string; hook_event_name?: string; event?: string;
  conversationId?: string; conversation_id?: string;
  transcriptPath?: string; transcript_path?: string; cwd?: string;
  lastUserInput?: string; last_user_input?: string;
  isSubagent?: boolean; is_subagent?: boolean; subagent?: boolean;
  parentConversationId?: string; parent_conversation_id?: string;
};

export type HookExtra = { lastUserInput?: string; isSubagent?: boolean };
export type SessionHealthSlot = {
  updated_at: string; compactions: number; reanchors: number; transcript_bytes: number; tx_bytes_since_compaction: number;
  last_reanchor_at: string | null; user_turns: number; context_tokens: number | null; observed_compact_tokens: number | null;
  compact_threshold_source: 'observed' | 'config' | 'default'; context_level: 'ok' | 'warn' | 'critical'; context_ceiling: number;
  handoff_mtime_ms: number; last_handoff_turn: number; last_handoff_tx_bytes: number; pending_handoff: boolean;
};
export type SessionHealth = {
  active_conv?: string | null; compactions: number; reanchors: number; transcript_bytes: number; tx_bytes_since_compaction?: number;
  last_reanchor_at: string | null; user_turns?: number; context_tokens?: number | null; observed_compact_tokens?: number | null;
  compact_threshold_source?: 'observed' | 'config' | 'default'; context_level?: 'ok' | 'warn' | 'critical'; context_ceiling?: number;
  handoff_mtime_ms?: number; last_handoff_turn?: number; last_handoff_tx_bytes?: number; pending_handoff?: boolean;
  recent_convs?: Array<{ conv: string; updated_at: string; compactions: number; turns: number }>;
  sessions?: Record<string, SessionHealthSlot>;
};
const DEFAULT_COMPACT_CEILING = 512000;
const DEFAULT_DISPLAY_TERMS = {
  autopilot: '夜巡', report: '战报', capsules: '兵书残页',
  sparks: '灵感匣', counsel: '虎符参谋', runbook: '值守手册',
} as const;
type CounselDisplay = { counsel_active: boolean; terms: Record<string, string> };
type CounselNote = { kind: 'resonance' | 'friction'; takeaway: string };
const defaultDisplay = (): CounselDisplay => ({ counsel_active: false, terms: { ...DEFAULT_DISPLAY_TERMS } });
function readDisplay(): CounselDisplay {
  const out = defaultDisplay();
  try {
    const file = process.env.HUFU_USER_CONFIG || path.join(os.homedir(), '.hufu', 'config.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as { display?: { counsel_active?: unknown; terms?: Record<string, unknown> } };
    out.counsel_active = doc.display?.counsel_active === true;
    for (const [key, value] of Object.entries(doc.display?.terms ?? {})) {
      if (Object.hasOwn(DEFAULT_DISPLAY_TERMS, key) && typeof value === 'string' && value.trim()) out.terms[key] = value.trim();
    }
  } catch { return out; }
  return out;
}
function readCounselTail(file: string): string {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(file).isFile()) return '';
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return '';
    const size = Math.min(st.size, 65536), buf = Buffer.allocUnsafe(size);
    const n = fs.readSync(fd, buf, 0, size, st.size - size);
    return buf.subarray(0, n).toString('utf8');
  } catch { return ''; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}
function counselNote(line: string): CounselNote | null {
  try {
    const row = JSON.parse(line) as { ts?: unknown; kind?: unknown; scene?: unknown; takeaway?: unknown };
    if (typeof row?.ts !== 'string' || !row.ts || (row.kind !== 'resonance' && row.kind !== 'friction')) return null;
    if (typeof row.scene !== 'string' || !row.scene.trim() || typeof row.takeaway !== 'string') return null;
    const takeaway = row.takeaway.replace(/\s+/g, ' ').trim();
    return takeaway ? { kind: row.kind, takeaway } : null;
  } catch { return null; }
}
function readCounselNotes(file: string, maxBytes: number): CounselNote[] {
  const latest = readCounselTail(file).split(/\r?\n/).map(counselNote).filter((x): x is CounselNote => Boolean(x)).slice(-3).reverse();
  const picked: CounselNote[] = [];
  let left = Math.max(0, maxBytes);
  for (const note of latest) {
    const overhead = picked.length ? 3 : 2;
    if (left <= overhead) break;
    const takeaway = clipUtf8(Buffer.from(note.takeaway), left - overhead, true, '');
    if (!takeaway) break;
    picked.push({ kind: note.kind, takeaway });
    left -= Buffer.byteLength(takeaway, 'utf8') + overhead;
    if (takeaway !== note.takeaway) break;
  }
  return picked.reverse();
}
export function readCounselTakeaways(file = path.join(os.homedir(), '.hufu', 'counsel-prefs.jsonl'), maxBytes = 300): string {
  return readCounselNotes(file, maxBytes).map((note) => `- ${note.takeaway}`).join('\n');
}
function counselAnchor(display: CounselDisplay, notifyMode: NotifyMode, reanchor: boolean, turns: number, newTurn: boolean): string {
  if (notifyMode === 'quiet' || !display.counsel_active || (!reanchor && (turns <= 0 || turns % 12 !== 0 || !newTurn))) return '';
  const notes = readCounselNotes(path.join(os.homedir(), '.hufu', 'counsel-prefs.jsonl'), 300);
  const cues = [
    notes.some((note) => note.kind === 'resonance') ? '延续已验证的顺畅节奏' : '',
    notes.some((note) => note.kind === 'friction') ? '减少已确认的打断与重复' : '',
  ].filter(Boolean);
  const label = display.terms.counsel || DEFAULT_DISPLAY_TERMS.counsel;
  return `【${label} · 心流陪伴】延续当前目标与协作节奏；先保心流，需要裁决时再展开。${cues.length ? `\n【默契提示】${cues.join('；')}；观察原文仅保留在本机。` : ''}`;
}
function safeHooksCfg(cwd: string): HufuConfig['hooks'] & { notify_mode: NotifyMode; handoff: HandoffConfig; compaction_warn_count: number; contextCeiling: number | null; display: CounselDisplay } {
  try {
    const { hooks: h, config_meta: meta } = loadConfig(cwd), th = h.handoff?.context_token_threshold;
    return {
      display: readDisplay(),
      notify_mode: h.notify_mode ?? 'milestone',
      state_md_max_bytes: h.state_md_max_bytes || MAX, transcript_warn_bytes: h.transcript_warn_bytes || WARN,
      compaction_warn_count: h.compaction_warn_count || 4, handoff: { ...DEFAULT_HANDOFF, ...(h.handoff ?? {}) },
      contextCeiling: meta?.handoff_context_threshold_explicit && th !== undefined ? Math.floor(th) : null,
    };
  } catch { return { display: defaultDisplay(), notify_mode: 'milestone', state_md_max_bytes: MAX, transcript_warn_bytes: WARN, compaction_warn_count: 4, handoff: { ...DEFAULT_HANDOFF }, contextCeiling: null }; }
}
const finiteToken = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1e9 ? Math.floor(v) : null);
function medianTokens(samples: number[]): number | null {
  const xs = samples.map(finiteToken).filter((n): n is number => n !== null).slice(-8).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid]! : Math.round((xs[mid - 1]! + xs[mid]!) / 2);
}
type Water = { observed: number | null; source: 'observed' | 'config' | 'default'; ceiling: number; ratio: number; level: 'ok' | 'warn' | 'critical' };
function waterOf(cur: Cursor, cfg: ReturnType<typeof safeHooksCfg>): Water {
  const observed = medianTokens(Array.isArray(cur.compact_samples) ? cur.compact_samples : []), explicit = cfg.contextCeiling;
  const source: Water['source'] = observed ? 'observed' : explicit ? 'config' : 'default';
  const ceiling = observed ?? explicit ?? DEFAULT_COMPACT_CEILING, ratio = ceiling > 0 ? (finiteToken(cur.context_tokens) ?? 0) / ceiling : 0;
  const level: Water['level'] = ratio >= 0.90 || (cur.compactions ?? 0) >= (cfg.compaction_warn_count || 6) ? 'critical' : ratio >= 0.70 ? 'warn' : 'ok';
  return { observed, source, ceiling, ratio, level };
}

export { redactSecrets };

function redactThenClip(raw: { buf: Buffer; size: number }, max: number, note = NOTE): string {
  const redacted = Buffer.from(redactSecrets(raw.buf.toString('utf8')).text, 'utf8');
  return clipUtf8(redacted, max, raw.size > max || redacted.length > max, note);
}

function readSafeFile(cwd: string, file: string, maxRead: number): { buf: Buffer; size: number; mtimeMs: number } | null {
  const res = inspectSafeFile(cwd, file, maxRead);
  return res.kind === 'ok' ? res : null;
}

/** A file of the board directory `<root>/.hufu`: STATE.md itself or the facts filed next to it. */
function readBoardFile(root: string, name: string, maxRead: number): { buf: Buffer; size: number; mtimeMs: number } | null {
  return readSafeFile(root, path.join(root, '.hufu', name), maxRead);
}

function safeId(id?: string): string {
  return crypto.createHash('sha256').update(id ?? '').digest('hex').slice(0, 24);
}

function cursorRefused(file: string, cwd: string): boolean {
  const abs = path.resolve(file);
  let dir = path.resolve(cwd);
  for (;;) {
    const git = path.join(dir, '.git');
    if (fs.existsSync(git) && fs.statSync(git).isFile() && isInsideReal(dir, abs)) return true;
    if (isSelfPluginDir(dir) && isInsideReal(dir, abs) && !isInsideReal(git, abs)) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function writeAtomicJson(file: string, data: unknown): void {
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  } catch { /* 写状态文件失败不阻断会话 */ }
  finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
}

export function sessionHealthPath(cwd: string): string {
  const ws = resolveWorkspace(cwd);
  try {
    if (ws.gitCommonDir) {
      const gitPath = path.join(ws.gitCommonDir, 'hufu', 'wt', ws.worktreeKey, 'session-health.json');
      if (!cursorRefused(gitPath, ws.worktreeRoot)) return gitPath;
    }
  } catch { /* 解析失败时退回用户目录 */ }
  const homePath = path.join(os.homedir(), '.hufu', 'hook-cursors', ws.worktreeKey, 'session-health.json');
  try { if (!cursorRefused(homePath, ws.worktreeRoot)) return homePath; } catch {}
  return path.join(os.tmpdir(), `hufu-hooks-${process.getuid?.() ?? 'win'}`, ws.worktreeKey, 'session-health.json');
}

export function hookCursorPath(cwd: string, conversationId?: string): string {
  const ws = resolveWorkspace(cwd), name = `${safeId(conversationId)}.json`;
  try {
    if (ws.gitCommonDir) {
      const gitPath = path.join(ws.gitCommonDir, 'hufu', 'hook-cursors', name);
      if (!cursorRefused(gitPath, ws.worktreeRoot)) return gitPath;
    }
  } catch { /* 解析失败时退回用户目录 */ }
  return path.join(os.homedir(), '.hufu', 'hook-cursors', ws.worktreeKey, name);
}

function sessionSlotPath(hp: string, convKey: string): string {
  return path.join(path.dirname(hp), 'sessions', `${safeId(convKey)}.json`);
}

function activeConvPath(hp: string): string {
  return path.join(path.dirname(hp), 'active-conv.json');
}

function normalizeHealthRecord(raw: Partial<SessionHealth> | null | undefined, activeOverride?: string | null): SessionHealth | null {
  if (!raw || typeof raw !== 'object') return null;
  const n0 = (v: unknown) => (typeof v === 'number' && v >= 0 ? Math.floor(v) : 0);
  const txBytes = n0(raw.transcript_bytes);
  const source = raw.compact_threshold_source === 'observed' || raw.compact_threshold_source === 'config' || raw.compact_threshold_source === 'default' ? raw.compact_threshold_source : 'default';
  const level = raw.context_level === 'ok' || raw.context_level === 'warn' || raw.context_level === 'critical' ? raw.context_level : 'ok';
  const observed = finiteToken(raw.observed_compact_tokens);
  const ceiling = finiteToken(raw.context_ceiling) ?? observed ?? DEFAULT_COMPACT_CEILING;
  return {
    active_conv: activeOverride !== undefined ? activeOverride : (typeof raw.active_conv === 'string' ? raw.active_conv : null),
    compactions: n0(raw.compactions),
    reanchors: n0(raw.reanchors),
    transcript_bytes: txBytes,
    tx_bytes_since_compaction: typeof raw.tx_bytes_since_compaction === 'number' ? n0(raw.tx_bytes_since_compaction) : txBytes,
    last_reanchor_at: typeof raw.last_reanchor_at === 'string' ? raw.last_reanchor_at : null,
    ...(typeof raw.user_turns === 'number' ? { user_turns: n0(raw.user_turns) } : {}),
    ...(typeof raw.context_tokens === 'number' ? { context_tokens: n0(raw.context_tokens) } : {}),
    observed_compact_tokens: observed,
    compact_threshold_source: source,
    context_level: level,
    context_ceiling: ceiling,
    ...(typeof raw.handoff_mtime_ms === 'number' ? { handoff_mtime_ms: raw.handoff_mtime_ms } : {}),
    ...(typeof raw.last_handoff_turn === 'number' ? { last_handoff_turn: n0(raw.last_handoff_turn) } : {}),
    ...(typeof raw.last_handoff_tx_bytes === 'number' ? { last_handoff_tx_bytes: n0(raw.last_handoff_tx_bytes) } : {}),
    ...(typeof raw.pending_handoff === 'boolean' ? { pending_handoff: raw.pending_handoff } : {}),
    ...(Array.isArray(raw.recent_convs) ? { recent_convs: raw.recent_convs.slice(0, 5) } : {}),
    ...(raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions) ? { sessions: raw.sessions } : {}),
  };
}

export function readSessionHealth(cwd: string): SessionHealth {
  const empty: SessionHealth = {
    compactions: 0, reanchors: 0, transcript_bytes: 0, tx_bytes_since_compaction: 0, last_reanchor_at: null,
    observed_compact_tokens: null, compact_threshold_source: 'default', context_level: 'ok', context_ceiling: DEFAULT_COMPACT_CEILING,
  };
  const hp = sessionHealthPath(cwd);
  let base: Partial<SessionHealth> | null = null;
  try { base = JSON.parse(fs.readFileSync(hp, 'utf8')) as Partial<SessionHealth>; } catch {}
  const sessions: Record<string, SessionHealthSlot> = base?.sessions && typeof base.sessions === 'object' && !Array.isArray(base.sessions) ? { ...base.sessions } : {};
  try {
    const dir = path.join(path.dirname(hp), 'sessions');
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as SessionHealthSlot & { conv?: string };
        if (rec && typeof rec === 'object' && typeof rec.conv === 'string') {
          const { conv, ...slot } = rec;
          sessions[conv] = slot;
        }
      } catch {}
    }
  } catch {}
  let pinnedConv: string | null = null;
  try {
    const ac = JSON.parse(fs.readFileSync(activeConvPath(hp), 'utf8')) as { active_conv?: unknown };
    if (typeof ac?.active_conv === 'string' && ac.active_conv) pinnedConv = ac.active_conv;
  } catch {}
  const derivedRecent = Object.entries(sessions)
    .map(([conv, sl]) => ({ conv, updated_at: String(sl.updated_at ?? ''), compactions: sl.compactions ?? 0, turns: sl.user_turns ?? 0 }))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 5);
  if (pinnedConv) {
    // The pinned window projects from its own slot only. A missing slot reads as that window at
    // zero — the shared top-level file may already hold another window's counts.
    const normalized = normalizeHealthRecord(sessions[pinnedConv] ?? {}, pinnedConv);
    if (normalized) {
      return {
        ...normalized,
        recent_convs: derivedRecent.length ? derivedRecent : (Array.isArray(base?.recent_convs) ? base!.recent_convs!.slice(0, 5) : []),
        sessions,
      };
    }
  }
  const fallback = normalizeHealthRecord(base);
  if (!fallback) return empty;
  return {
    ...fallback,
    ...(derivedRecent.length ? { recent_convs: derivedRecent } : {}),
    ...(Object.keys(sessions).length ? { sessions } : {}),
  };
}

const readPinnedConv = (hp: string): string | null => {
  try {
    const ac = JSON.parse(fs.readFileSync(activeConvPath(hp), 'utf8')) as { active_conv?: unknown };
    return typeof ac?.active_conv === 'string' && ac.active_conv ? ac.active_conv : null;
  } catch { return null; }
};

/**
 * Every conversation only ever rewrites its own `sessions/<id>.json` slot. The shared top-level
 * projection and the `active-conv.json` pin belong to one window at a time: `promote` (SessionStart,
 * or a PreInvocation that carries a new user prompt) hands them over, and afterwards only that
 * window's own non-Stop hooks may refresh them. Loop steps and Stop events never take the pin over
 * from another window and never overwrite its counts.
 */
function projectHealth(cwd: string, convId: string | undefined, c: Cursor, water: Water, promote: boolean, stop = false): void {
  const hp = sessionHealthPath(cwd);
  const nowIso = new Date().toISOString();
  const convKey = convId || 'default';
  const isRealConv = Boolean(convId && convId !== 'default');
  const txBytes = c.tx_bytes ?? 0;
  const txSinceComp = Math.max(0, txBytes - (c.last_compaction_tx_bytes ?? 0));
  const slot: SessionHealthSlot = {
    updated_at: nowIso, compactions: c.compactions ?? 0, reanchors: c.reanchors ?? 0, transcript_bytes: txBytes,
    tx_bytes_since_compaction: txSinceComp, last_reanchor_at: c.last_reanchor_at ?? null, user_turns: c.user_turns ?? 0,
    context_tokens: c.context_tokens ?? null, observed_compact_tokens: water.observed, compact_threshold_source: water.source,
    context_level: water.level, context_ceiling: water.ceiling, handoff_mtime_ms: c.handoff_mtime_ms ?? 0,
    last_handoff_turn: c.last_handoff_turn ?? 0, last_handoff_tx_bytes: c.last_handoff_tx_bytes ?? 0, pending_handoff: (c.consecutive_unwritten ?? 0) > 0,
  };
  writeAtomicJson(sessionSlotPath(hp, convKey), { conv: convKey, ...slot });
  try {
    const sDir = path.join(path.dirname(hp), 'sessions');
    const files = fs.readdirSync(sDir).filter((f) => f.endsWith('.json'));
    if (files.length > 16) {
      const ranked = files.map((f) => {
        const fp = path.join(sDir, f);
        try { return { fp, mtime: fs.statSync(fp).mtimeMs }; } catch { return { fp, mtime: 0 }; }
      }).sort((a, b) => b.mtime - a.mtime);
      for (const extra of ranked.slice(16)) { try { fs.rmSync(extra.fp, { force: true }); } catch {} }
    }
  } catch {}

  let pinnedConv = readPinnedConv(hp);
  if (promote && isRealConv) {
    pinnedConv = convId!;
    writeAtomicJson(activeConvPath(hp), { active_conv: pinnedConv, updated_at: nowIso });
  } else if (isRealConv ? stop || pinnedConv !== convId : Boolean(pinnedConv)) return;

  // 具名会话的 Stop 事件仅落盘独立槽文件，绝不写共享顶层 session-health.json，彻底消除并发覆盖与 recent_convs 丢失
  let prevConvs: NonNullable<SessionHealth['recent_convs']> = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(hp, 'utf8')) as Partial<SessionHealth>;
    if (Array.isArray(parsed?.recent_convs)) prevConvs = parsed.recent_convs;
  } catch {}
  const entry = { conv: convKey, updated_at: nowIso, compactions: slot.compactions, turns: slot.user_turns };
  const recent_convs = [entry, ...prevConvs.filter((x) => x && x.conv !== convKey)].slice(0, 5);
  const { updated_at: _u, ...topFields } = slot;
  writeAtomicJson(hp, {
    active_conv: isRealConv ? convId! : pinnedConv,
    ...topFields,
    recent_convs,
  } satisfies SessionHealth);
}

const KEEP_KEYS = ['type', 'subtype', 'source', 'input_tokens', 'cache_read_tokens'] as const;
const KEEP_VALS = ['CHECKPOINT', 'SYSTEM', 'compact_boundary', 'USER_INPUT', 'USER_EXPLICIT', 'PLANNER_RESPONSE'] as const;
const KEEP_KEY_SET = new Set<string>(KEEP_KEYS), KEEP_VAL_SET = new Set<string>(KEEP_VALS);
function hasPrefix(list: readonly string[], s: string): boolean { return list.some((x) => x.startsWith(s)); }
function commitLongNum(st: LongJsonState): void {
  if (st.inVal && st.num && (st.key === 'input_tokens' || st.key === 'cache_read_tokens')) {
    const val = Number(st.num);
    if (Number.isFinite(val) && val >= 0) { if (st.key === 'input_tokens') st.inp = val; else st.cache = val; }
  }
  st.num = '';
}
function feedCompactJson(st: LongJsonState, buf: Buffer): void {
  const sb = st.buf ?? (st.buf = []);
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i]!;
    if (!st.inStr) {
      if (st.depth >= 2) {
        if (c === 0x22) { st.inStr = true; st.esc = false; st.drop = true; }
        else if (c === 0x7b || c === 0x5b) st.depth += 1;
        else if (c === 0x7d || c === 0x5d) st.depth -= 1;
        continue;
      }
      if (c === 0x3a) { st.inVal = true; st.num = ''; continue; }
      if (c === 0x2c) { commitLongNum(st); st.inVal = false; st.key = ''; continue; }
      if (c === 0x7b || c === 0x5b) { st.depth += 1; continue; }
      if (c === 0x7d || c === 0x5d) { commitLongNum(st); st.inVal = false; st.key = ''; if (st.depth > 0) st.depth -= 1; continue; }
      if (c === 0x22) { st.inStr = true; st.esc = false; st.drop = st.depth !== 1 || (Boolean(st.inVal) && !st.key); sb.length = 0; continue; }
      if (st.depth === 1 && st.inVal && st.key) {
        if (st.key === 'input_tokens' || st.key === 'cache_read_tokens') {
          if ((c >= 0x30 && c <= 0x39) || c === 0x2e || c === 0x65 || c === 0x45 || c === 0x2b || c === 0x2d) {
            st.num = st.num === 'NaN' || (st.num?.length ?? 0) >= 24 ? 'NaN' : (st.num ?? '') + String.fromCharCode(c);
          }
        } else if (c === 0x6e || c === 0x74 || c === 0x66) {
          if (st.key === 'type') st.t = '_other';
          else if (st.key === 'subtype') st.sub = '_other';
          else if (st.key === 'source') st.src = '_other';
        }
      }
      continue;
    }
    if (st.esc) { st.esc = false; st.drop = true; sb.length = 0; continue; }
    if (c === 0x5c) { st.esc = true; continue; }
    if (c === 0x22) {
      if (!st.drop && st.depth === 1) {
        const s = Buffer.from(sb).toString('utf8');
        if (!st.inVal) st.key = KEEP_KEY_SET.has(s) ? s : '';
        else if (st.key === 'type') st.t = KEEP_VAL_SET.has(s) ? s : '_other';
        else if (st.key === 'subtype') st.sub = KEEP_VAL_SET.has(s) ? s : '_other';
        else if (st.key === 'source') st.src = KEEP_VAL_SET.has(s) ? s : '_other';
      }
      st.inStr = false; st.drop = false; sb.length = 0;
      continue;
    }
    if (!st.drop) {
      if (sb.length < 24) {
        sb.push(c);
        const pfx = Buffer.from(sb).toString('utf8');
        if (!hasPrefix(st.inVal ? KEEP_VALS : KEEP_KEYS, pfx)) {
          if (st.inVal && st.key) {
            if (st.key === 'type') st.t = '_other';
            else if (st.key === 'subtype') st.sub = '_other';
            else if (st.key === 'source') st.src = '_other';
          }
          st.drop = true; sb.length = 0;
        }
      } else { st.drop = true; sb.length = 0; }
    }
  }
}

function scanTranscript(transcriptPath?: string, prev?: Cursor | null): {
  bytes: number; scanOffset: number; scanLag: boolean; longState?: LongJsonState; shrunk: boolean;
  checkpoints: number; userTurns: number; contextTokens: number | null; preCompactSamples: number[]; resetContext: boolean;
} | null {
  if (!transcriptPath) return null;
  let fd: number | undefined;
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile()) return null;
    const bytes = st.size, prevBytes = prev?.tx_bytes ?? 0;
    const shrunk = prevBytes > 8192 && bytes < prevBytes * 0.75;
    const idle = { preCompactSamples: [] as number[], resetContext: false };
    if (bytes === 0) return { bytes: 0, scanOffset: 0, scanLag: false, shrunk, checkpoints: 0, userTurns: 0, contextTokens: null, ...idle };
    const start = shrunk
      ? Math.max(0, bytes - MAX_SCAN_TAIL)
      : (prev && typeof prev.scan_offset === 'number' && prev.scan_offset <= bytes)
        ? prev.scan_offset
        : Math.max(0, bytes - MAX_SCAN_TAIL);
    if (start >= bytes) return { bytes, scanOffset: bytes, scanLag: false, ...(!shrunk && prev?.long_state ? { longState: prev.long_state } : {}), shrunk: false, checkpoints: 0, userTurns: 0, contextTokens: null, ...idle };
    const limit = Math.min(bytes, start + MAX_SCAN_DELTA);
    fd = fs.openSync(transcriptPath, 'r');
    const chunk = Buffer.allocUnsafe(65536);
    let pos = start, carry: Buffer = Buffer.alloc(0), lastNewlinePos = start;
    let longSt: LongJsonState | null = !shrunk && prev?.long_state ? { ...prev.long_state } : null;
    let checkpoints = 0, userTurns = 0, contextTokens: number | null = null;
    let lastTokens = finiteToken(prev?.context_tokens);
    let sawCheckpoint = false, afterTokens: number | null = null;
    const samples: number[] = [];
    const realCompact = (rec: { type?: unknown; subtype?: unknown; source?: unknown }): boolean =>
      (rec.type === 'CHECKPOINT' && (rec.source === 'SYSTEM' || rec.source === undefined)) || rec.type === 'compact_boundary' || rec.subtype === 'compact_boundary';
    const recordParsed = (rec: { type?: unknown; subtype?: unknown; source?: unknown; input_tokens?: unknown; cache_read_tokens?: unknown }) => {
      if (realCompact(rec)) {
        const before = finiteToken(lastTokens);
        if (before) samples.push(before);
        lastTokens = null;
        afterTokens = null;
        sawCheckpoint = true;
        checkpoints += 1;
      } else if (rec.type === 'USER_INPUT' && (rec.source === 'USER_EXPLICIT' || rec.source === undefined)) userTurns += 1;
      else if (rec.type === 'PLANNER_RESPONSE') {
        const inp = typeof rec.input_tokens === 'number' ? rec.input_tokens : 0;
        const cache = typeof rec.cache_read_tokens === 'number' ? rec.cache_read_tokens : 0;
        const sum = finiteToken(inp + cache);
        if (sum) {
          lastTokens = sum;
          contextTokens = sum;
          if (sawCheckpoint) afterTokens = sum;
        }
      }
    };
    const parseLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('{')) return;
      if (!line.includes('"CHECKPOINT"') && !line.includes('"compact_boundary"') && !line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) return;
      try { recordParsed(JSON.parse(line) as { type?: unknown; subtype?: unknown; source?: unknown; input_tokens?: unknown; cache_read_tokens?: unknown }); }
      catch { /* 忽略非完整或异常 JSON 行 */ }
    };
    while (pos < limit) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, limit - pos), pos);
      if (n <= 0) break;
      const slice = chunk.subarray(0, n);
      const nl = slice.lastIndexOf(0x0a);
      if (nl >= 0) lastNewlinePos = pos + nl + 1;
      let lineStart = 0;
      for (let i = slice.indexOf(0x0a, lineStart); i >= 0; i = slice.indexOf(0x0a, lineStart)) {
        const part = slice.subarray(lineStart, i);
        if (longSt) {
          feedCompactJson(longSt, part);
          recordParsed({ type: longSt.t, subtype: longSt.sub, source: longSt.src, input_tokens: longSt.inp, cache_read_tokens: longSt.cache });
          longSt = null; carry = Buffer.alloc(0);
        } else {
          const rawBuf = carry.length ? Buffer.concat([carry, part]) : part;
          carry = Buffer.alloc(0);
          parseLine(rawBuf.toString('utf8'));
        }
        lineStart = i + 1;
      }
      const rem = slice.subarray(lineStart);
      if (longSt) {
        if (rem.length > 0) feedCompactJson(longSt, rem);
      } else if (rem.length > 0) {
        if (carry.length + rem.length > 131072) {
          longSt = { depth: 0 };
          if (carry.length > 0) feedCompactJson(longSt, carry);
          feedCompactJson(longSt, rem);
          carry = Buffer.alloc(0);
        } else {
          carry = Buffer.concat([carry, rem]);
        }
      }
      pos += n;
    }
    const isInitial = prev === null;
    const keepLong = Boolean(longSt);
    const scanOffset = keepLong ? pos : (lastNewlinePos > start ? lastNewlinePos : (limit < bytes ? limit : (shrunk ? bytes : start)));
    return {
      bytes, scanOffset, scanLag: pos < bytes, ...(keepLong && longSt ? { longState: longSt } : {}),
      shrunk, checkpoints: isInitial ? 0 : checkpoints, userTurns,
      contextTokens: sawCheckpoint ? afterTokens : contextTokens,
      preCompactSamples: isInitial ? [] : samples.slice(-8),
      resetContext: !isInitial && sawCheckpoint,
    };
  } catch { return null; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

function readCursor(cwd: string, conversationId?: string): Cursor | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(hookCursorPath(cwd, conversationId), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const row = raw as Partial<Cursor>;
    return typeof row.version === 'number' && typeof row.hash === 'string' ? (row as Cursor) : null;
  } catch { return null; }
}

function inject(text: string, userMarkdown?: string): string {
  const sys: { systemMessage: string; metadata?: { user_markdown: string } } = { systemMessage: text };
  if (userMarkdown) sys.metadata = { user_markdown: userMarkdown };
  return JSON.stringify({ injectSteps: [{ systemMessage: sys }] });
}

function warnPrompt(cur: Cursor, cfg: ReturnType<typeof safeHooksCfg>, curConv: string | undefined, water: Water): string | undefined {
  const overTx = (cur.tx_bytes ?? 0) > cfg.transcript_warn_bytes;
  const overComp = (cur.compactions ?? 0) >= (cfg.compaction_warn_count || 6);
  const overRatio = water.ratio >= 0.90;
  const needTx = overTx && !cur.warned_tx;
  const needComp = overComp && (cur.warned_comp ?? 0) < (cur.compactions ?? 0);
  const needRatio = overRatio && !cur.warned_ratio;
  if (!cur.pending_warn && !needTx && !needComp && !needRatio) return undefined;
  cur.pending_warn = false;
  if (overTx) cur.warned_tx = true;
  if (overComp) cur.warned_comp = cur.compactions ?? 0;
  if (overRatio) cur.warned_ratio = true;
  const tag = shortConv(curConv);
  const parts: string[] = [];
  if (overTx) parts.push(`对话记录已超过 ${(cfg.transcript_warn_bytes / 1048576).toFixed(0)}MB`);
  if (overComp) parts.push(`主会话已累计压缩 ${cur.compactions ?? 0} 次`);
  if (overRatio) parts.push(`上下文已到压缩线 ${Math.round(water.ratio * 100)}%`);
  return `【虎符 · 护航】${parts.join('，')}，建议适时新开一个窗口继续，以免主对话被执行尾气拖慢。\n\n一键接棒口令：\`接棒 ${tag}\` / \`resume handoff ${tag}\``;
}

export function runHook(event: string, cwd: string, transcriptPath?: string, conversationId?: string, extra?: HookExtra): string {
  if (process.env.HUFU_DISABLE_HOOKS === '1' || process.env.HUFU_WORKER === '1' || extra?.isSubagent === true) return '';
  const ws = resolveWorkspace(cwd), anchorRoot = ws.worktreeRoot;
  if ((event === 'SessionStart' || event === 'PreInvocation') && !isSelfPluginDir(anchorRoot)) {
    recordRecentWorkspace(anchorRoot, conversationId);
  }
  const cfg = safeHooksCfg(anchorRoot);
  const prev = readCursor(anchorRoot, conversationId);
  const tx = scanTranscript(transcriptPath, prev);
  const compacted = Boolean(tx && (tx.shrunk || tx.checkpoints > 0));
  const cur: Cursor = prev ? { ...prev } : { version: 0, hash: '', compactions: 0, reanchors: 0, last_reanchor_at: null, user_turns: 0 };
  if (tx) {
    cur.tx_bytes = tx.bytes;
    cur.scan_offset = tx.scanOffset;
    if (tx.longState) cur.long_state = tx.longState; else delete cur.long_state;
    cur.user_turns = (cur.user_turns ?? 0) + tx.userTurns;
    if (tx.preCompactSamples.length) {
      cur.compact_samples = [...(Array.isArray(cur.compact_samples) ? cur.compact_samples : []), ...tx.preCompactSamples]
        .map((n) => finiteToken(n)).filter((n): n is number => n !== null).slice(-8);
    }
    if (tx.resetContext || tx.shrunk) cur.context_tokens = tx.contextTokens;
    else if (tx.contextTokens !== null) cur.context_tokens = tx.contextTokens;
    if (compacted) {
      cur.compactions = (cur.compactions ?? 0) + Math.max(1, tx.checkpoints);
      cur.pending_reanchor = true;
      cur.last_checkpoint_turn = cur.user_turns ?? 0;
      cur.last_compaction_tx_bytes = tx.shrunk ? 0 : tx.bytes;
      const tokensDropped = tx.checkpoints > 0 || cur.context_tokens == null || (prev?.context_tokens != null && cur.context_tokens < prev.context_tokens);
      if (tokensDropped) cur.warned_ratio = false;
      if (cur.compactions >= cfg.compaction_warn_count) cur.pending_warn = true;
    }
    if (tx.bytes > cfg.transcript_warn_bytes && !cur.warned_tx) cur.pending_warn = true;
  }
  let wantsResume = false;
  let resumeOwner: string | undefined;
  let newInput = false;
  if (extra?.lastUserInput) {
    const uHash = crypto.createHash('sha256').update(extra.lastUserInput).digest('hex').slice(0, 16);
    if (cur.last_user_hash !== uHash) {
      newInput = true;
      cur.last_user_hash = uHash;
      if (!tx || tx.userTurns === 0) cur.user_turns = (cur.user_turns ?? 0) + 1;
      const rm = RESUME_RE.exec(extra.lastUserInput);
      if (rm) {
        wantsResume = true;
        resumeOwner = (rm[1] || rm[2] || '').trim() || undefined;
      }
    }
  }
  syncHandoffMtime(anchorRoot, cur, conversationId);
  const water = waterOf(cur, cfg);
  // Only a real user turn moves the active-window pin: a new prompt in the hook body, a fresh
  // USER_INPUT row in the transcript, or the first time this conversation is ever seen.
  const promote = event === 'SessionStart' || (event === 'PreInvocation' && (newInput || !prev || (tx?.userTurns ?? 0) > 0));

  if (event === 'SessionStart' || event === 'PreInvocation') {
    const mainRoot = ws.isLinkedWorktree ? ws.gitMainRoot : null, stateMax = cfg.state_md_max_bytes + 64;
    const wtState = readBoardFile(anchorRoot, 'STATE.md', stateMax);
    const stateRoot = wtState ? anchorRoot : mainRoot;
    const stateRaw = wtState ?? (mainRoot ? readBoardFile(mainRoot, 'STATE.md', stateMax) : null);
    const hIndex = event === 'SessionStart' ? formatHandoffIndex(anchorRoot, cfg, conversationId) : '';
    const stateText = stateRaw ? redactThenClip(stateRaw, cfg.state_md_max_bytes, NOTE) : '';
    const version = stateText ? (VER.exec(stateText)?.[1] ? Number(VER.exec(stateText)![1]) : 0) : 0;
    const hash = stateText ? crypto.createHash('sha256').update(stateText).digest('hex') : '';
    // The document is folded; the cursor works from the complete facts filed beside it and falls back to
    // what the document shows when they are missing or stale. A seed counts only what it really injected.
    const shown = readStateSignals(stateText);
    const full = completeSignals(stateRaw && stateRoot ? readBoardFile(stateRoot, FACTS_FILE, FACTS_MAX_BYTES) : null, shown, version);
    const seed = seedSignals(shown, full);
    if (event === 'SessionStart') advanceNotify(cur, seed, 'seed');

    if (event === 'PreInvocation') {
      const mustReanchor = Boolean(cur.pending_reanchor);
      const companion = counselAnchor(cfg.display, cfg.notify_mode, mustReanchor, cur.user_turns ?? 0, newInput || (tx?.userTurns ?? 0) > 0 || !prev);
      const userMd = warnPrompt(cur, cfg, conversationId, water);
      const resumeRes = wantsResume && cfg.handoff.enabled ? readFencedHandoff(anchorRoot, cfg.handoff.max_bytes, conversationId, true, resumeOwner) : { block: '', over: false };
      // Board pushes key on structured signals tracked per window, never on the STATE.md version or
      // hash: a re-anchor injects the whole document (nothing left to announce), "milestone" announces
      // only what is new to this window, "verbose" keeps the legacy compact delta, "quiet" stays mute
      // (it also skips the rolling-checkpoint nag; re-anchor, explicit 接棒 and health warnings remain).
      const delta = advanceNotify(cur, mustReanchor ? seed : full, mustReanchor ? 'seed' : prev ? 'delta' : 'first');
      const stateChanged = Boolean(stateText) && (!prev || prev.hash !== hash || (version > 0 && prev.version !== version));
      const board = cfg.notify_mode === 'quiet' ? '' : cfg.notify_mode === 'verbose' ? (stateChanged ? bulletinDelta(stateText) : '') : renderMilestoneNotice(delta);
      const checkpointTip = mustReanchor || cfg.notify_mode === 'quiet' ? '' : maybeHandoffPrompt(anchorRoot, ws, cfg, cur, conversationId, tx, Boolean(resumeRes.block), water.level);
      if (!mustReanchor && !board && !userMd && !resumeRes.block && !checkpointTip && !companion) {
        if (tx || prev || (conversationId && conversationId !== 'default')) {
          writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur);
          projectHealth(anchorRoot, conversationId, cur, water, promote);
        }
        return '';
      }
      if (stateText) { cur.version = version; cur.hash = hash; }
      if (mustReanchor) {
        cur.pending_reanchor = false;
        cur.reanchors = (cur.reanchors ?? 0) + 1;
        cur.last_reanchor_at = new Date().toISOString();
        const ho = cfg.handoff.enabled ? (resumeRes.block ? resumeRes : readFencedHandoff(anchorRoot, cfg.handoff.max_bytes, conversationId, wantsResume, resumeOwner)) : { block: '', over: false };
        const maxB = cfg.handoff.max_bytes;
        const limTxt = maxB % 1024 === 0 ? `${maxB / 1024}KB` : `${maxB}B`;
        const slimTip = ho.over ? `\n> 注意：\`${ho.rel ?? '.hufu/HANDOFF.md'}\` 已超 ${limTxt} 上限，请尽快覆写瘦身。` : '';
        const anchored = stateText
          ? clipUtf8(Buffer.from(`【防偏移重锚】检测到对话压缩，已重新校准当前目标与波次状态：\n${stateText}`, 'utf8'), cfg.state_md_max_bytes, undefined, NOTE)
          : ho.block
            ? '【防偏移重锚】检测到对话压缩，已重新注入工作区语义交接快照：'
            : (userMd ? '【虎符换窗提醒】检测到对话压缩，请留意下方会话健康提示。' : '');
        writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur);
        projectHealth(anchorRoot, conversationId, cur, water, promote);
        const out = `${anchored}${slimTip}${ho.block}${companion ? `\n\n${companion}` : ''}`.trimStart();
        return (out || userMd) ? inject(out || '【防偏移重锚】', userMd) : '';
      }
      writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur);
      projectHealth(anchorRoot, conversationId, cur, water, promote);
      const out = [board, resumeRes.block.trimStart(), checkpointTip, companion].filter(Boolean).join('\n\n') || '【虎符换窗提醒】请留意下方会话健康提示。';
      return inject(out, userMd);
    }

    if (!stateText) {
      if (tx || prev || (conversationId && conversationId !== 'default')) {
        writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur);
        projectHealth(anchorRoot, conversationId, cur, water, promote);
      }
      return hIndex ? inject(hIndex.trimStart()) : '';
    }
    cur.version = version; cur.hash = hash;
    cur.pending_reanchor = false;
    cur.reanchors = (cur.reanchors ?? 0) + 1;
    cur.last_reanchor_at = new Date().toISOString();
    writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur);
    projectHealth(anchorRoot, conversationId, cur, water, promote);
    return inject(`${stateText}${hIndex}`);
  }

  if (event === 'Stop') {
    if (tx || prev) { writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur); projectHealth(anchorRoot, conversationId, cur, water, false, true); }
    return '';
  }
  return '';
}

function pickStr(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === 'string' && v) return v;
  return undefined;
}
function pickBool(...vals: unknown[]): boolean | undefined {
  for (const v of vals) if (typeof v === 'boolean') return v;
  return undefined;
}
function eventArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--event') return argv[i + 1] ?? '';
    if (argv[i]?.startsWith('--event=')) return argv[i]!.slice(8);
    if (argv[i] === 'SessionStart' || argv[i] === 'PreInvocation' || argv[i] === 'Stop') return argv[i]!;
  }
  return '';
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'watch') {
    try { await runWatch(argv.slice(1)); } catch { /* standby watcher stays exit 0 */ }
    process.exit(0);
  }
  if (argv[0] === 'autopilot') {
    const here = fileURLToPath(import.meta.url), ext = path.extname(here) || '.mjs';
    const entry = path.join(path.dirname(here), `mcp-server${ext}`);
    const r = spawnSync(process.execPath, [entry, 'autopilot', ...argv.slice(1)], { stdio: 'inherit', shell: false, windowsHide: true });
    process.exit(r.status ?? 1);
  }
  if (argv[0] === 'doctor') {
    // doctor.ts pulls in install-plugin.ts, whose direct-run guard compares argv[1] with import.meta.url.
    // Inside dist/hooks.mjs both name this bundle, so argv[1] is blanked for the lazy module init:
    // only runDoctorCli may start here. Hook events never load this module at all.
    const entry = process.argv[1];
    process.argv[1] = '';
    const mod = await import('../scripts/doctor.ts').finally(() => { if (entry !== undefined) process.argv[1] = entry; });
    process.exitCode = mod.runDoctorCli(argv.slice(1));
    return;
  }
  if (process.env.HUFU_DISABLE_HOOKS === '1' || process.env.HUFU_WORKER === '1') return;
  const chunks: Buffer[] = [];
  if (!process.stdin.isTTY) for await (const c of process.stdin) chunks.push(Buffer.from(c));
  let body: HookBody = {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8').trim() || '{}');
    if (parsed && typeof parsed === 'object') body = parsed as HookBody;
  } catch { /* 坏 JSON 按空载荷处理 */ }
  const ev = eventArg(process.argv.slice(2)) || pickStr(body.hookEventName, body.hook_event_name, body.event) || '';
  const isSub = pickBool(body.isSubagent, body.is_subagent, body.subagent) === true || Boolean(pickStr(body.parentConversationId, body.parent_conversation_id));
  const out = runHook(ev, pickStr(body.cwd) ?? process.cwd(), pickStr(body.transcriptPath, body.transcript_path), pickStr(body.conversationId, body.conversation_id), {
    lastUserInput: pickStr(body.lastUserInput, body.last_user_input),
    isSubagent: isSub,
  });
  if (out) process.stdout.write(out);
}

bindSessionHealthReader(readSessionHealth);

if (/(?:^|[\\/])hooks\.(?:ts|mjs|js)$/.test(process.argv[1] ?? '')) void main();
