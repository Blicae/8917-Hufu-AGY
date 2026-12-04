import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isInsideReal, isSelfPluginDir, resolveWorkspace } from './workspace.ts';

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
export const DEFAULT_COMPACT_CEILING = 512000;
export const finiteToken = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1e9 ? Math.floor(v) : null);
type ProjCursor = {
  tx_bytes?: number; last_compaction_tx_bytes?: number; compactions?: number; reanchors?: number; last_reanchor_at?: string | null;
  user_turns?: number; context_tokens?: number | null; handoff_mtime_ms?: number; last_handoff_turn?: number; last_handoff_tx_bytes?: number;
  consecutive_unwritten?: number;
};
type ProjWater = { observed: number | null; source: 'observed' | 'config' | 'default'; level: 'ok' | 'warn' | 'critical'; ceiling: number };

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

export function writeAtomicJson(file: string, data: unknown): void {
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
export function projectHealth(cwd: string, convId: string | undefined, c: ProjCursor, water: ProjWater, promote: boolean, stop = false): void {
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
