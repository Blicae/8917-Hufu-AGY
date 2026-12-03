/** 遥测只补 `source_label` 与 `error_code`；看板文案归 T15-W4-UI（`src/ui/views.ts`），doctor 提示归 T15-W4-ONBOARD（`scripts/doctor.ts`）。 */
import { execFile } from 'node:child_process';
import { buildRemoteRunnerEnv } from './env.ts';
import type { Ctx } from './mcp-snapshot.ts';
import type { HufuConfig, SshHostSpec, TelemetryPool, TelemetrySnapshot } from './types.ts';

/**
 * Built-in, zero-dependency Orca quota collection, shared with `scripts/telemetry-bridge.mjs`
 * (same parser, same thresholds, same redaction rules).
 */
const TIMEOUT_MS = 4000, BLOCKED_AT = 95, CAUTION_AT = 80;
const RESERVED = new Set(['__proto__', 'prototype', 'constructor']);
const WINDOW_NAMES = ['weekly', 'monthly', 'daily', 'session'];
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PREFIX_RE = /[A-Za-z0-9_-]*(?:sk|rk|pk|ghp|gho|github_pat|xox[baprs]|AKIA|ya29|glpat|gldt|glrt|AIza)[_-][A-Za-z0-9_-]{6,}/i;
const BEARER_RE = /(?:authorization:\s*)?bearer\s+[A-Za-z0-9._~+/=-]{6,}/i;
const JWT_RE = /[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/;
const SECRET_WORD_RE = /credential|password|secret|api[-_]?key|bearer|token/i;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const clock = (now: Date): Date => (now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date());
function numOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') return Number.isFinite(Number(value.trim())) ? Number(value.trim()) : null;
  return null;
}
const isOpaqueLabel = (id: string): boolean => id.length >= 24 && !/[._:-]/.test(id);
export const telemetryHasSecret = (id: string): boolean => SECRET_WORD_RE.test(id) || EMAIL_RE.test(id) || PREFIX_RE.test(id) || BEARER_RE.test(id) || JWT_RE.test(id) || isOpaqueLabel(id);
/** A published snapshot must carry no e-mail, token, bearer or JWT shaped text. */
export const telemetryLeakFree = (text: string): boolean => !EMAIL_RE.test(text) && !PREFIX_RE.test(text) && !BEARER_RE.test(text) && !JWT_RE.test(text);
export function isSafePoolId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const id = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/.test(id) || RESERVED.has(id)) return false;
  if (/(?:^|[_.:-])(?:sk|rk|pk|ghp|gho|github|xox|akia|ya29)[_.:-]/i.test(id)) return false;
  return !telemetryHasSecret(id);
}
const decisionFor = (used: number | null): string => (used == null ? 'ok' : used >= BLOCKED_AT ? 'blocked' : used >= CAUTION_AT ? 'caution' : 'ok');
const usageReason = (used: number | null, decision: string): string => (used == null ? 'usage_unknown' : decision === 'blocked' ? 'used_pct>=95' : decision === 'caution' ? 'used_pct>=80' : 'within_budget');
function epochMs(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n)) return Number.NaN;
  return n > 1e12 ? n : n > 1e9 ? n * 1000 : Number.NaN;
}
function hoursUntil(resetAt: unknown, now: Date): number | null {
  let stamp: number;
  if (typeof resetAt === 'number' || (typeof resetAt === 'string' && /^-?\d+(?:\.\d+)?$/.test(resetAt.trim()))) stamp = epochMs(resetAt);
  else if (typeof resetAt === 'string' && resetAt.trim() !== '') stamp = Date.parse(resetAt.trim());
  else return null;
  if (!Number.isFinite(stamp)) return null;
  return Math.round(((stamp - now.getTime()) / 3_600_000) * 100) / 100;
}
const accountRows = (raw: unknown): unknown[] | null => (Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.accounts) ? raw.accounts : null);
function looksLikeLimit(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (WINDOW_NAMES.some((name) => isRecord(value[name]))) return true;
  if (Array.isArray(value.buckets) && value.buckets.length > 0) return true;
  return numOrNull(value.usedPercent ?? value.used_pct) != null;
}
const isRateLimitMap = (value: unknown): value is Record<string, unknown> => isRecord(value) && Object.values(value).some(looksLikeLimit);
function rateLimitMap(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  if (isRateLimitMap(raw.rateLimits)) return raw.rateLimits;
  const result = raw.result;
  if (isRecord(result) && isRateLimitMap(result.rateLimits)) return result.rateLimits;
  return !Array.isArray(raw.accounts) && isRateLimitMap(raw) ? raw : null;
}
function poolKey(account: Record<string, unknown>): string {
  for (const candidate of [account.pool, account.provider]) if (typeof candidate === 'string' && isSafePoolId(candidate)) return candidate.trim();
  return '';
}
/** Same pool from several accounts/hosts: keep the highest water level. */
const remember = (pools: Record<string, TelemetryPool>, row: TelemetryPool): void => {
  const prev = pools[row.pool];
  if (!prev || (row.used_pct != null && (prev.used_pct == null || row.used_pct > prev.used_pct))) pools[row.pool] = row;
};
const optionalNum = (v: unknown): { burn_pressure?: number | null } => { const n = numOrNull(v); return n == null ? {} : { burn_pressure: n }; };
function poolsFromAccounts(rows: unknown[], now: Date): Record<string, TelemetryPool> {
  const pools: Record<string, TelemetryPool> = {};
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const key = poolKey(row);
    if (!key) continue;
    const used = numOrNull(row.used_pct ?? row.usedPercent), decision = decisionFor(used);
    remember(pools, { pool: key, decision, used_pct: used, cap_pct: numOrNull(row.cap_pct), hours_to_reset: numOrNull(row.hours_to_reset) ?? hoursUntil(row.reset_at ?? row.resetsAt, now), soft_warn: used != null && used >= CAUTION_AT, reason: usageReason(used, decision), ...optionalNum(row.burn_pressure) });
  }
  return pools;
}
function usableWindow(win: unknown, now: Date): { used: number; hours: number | null } | null {
  if (!isRecord(win)) return null;
  const used = numOrNull(win.usedPercent ?? win.used_pct);
  if (used == null) return null;
  const reset = Object.hasOwn(win, 'resetsAt') ? win.resetsAt : Object.hasOwn(win, 'reset_at') ? win.reset_at : win.resetAt;
  const hours = reset == null || reset === '' ? null : hoursUntil(reset, now);
  return hours != null && hours <= 0 ? null : { used, hours };
}
function poolsFromRateLimits(map: Record<string, unknown>, now: Date): Record<string, TelemetryPool> {
  const pools: Record<string, TelemetryPool> = {};
  for (const [key, info] of Object.entries(map)) {
    if (!isSafePoolId(key) || !isRecord(info)) continue;
    if (typeof info.status === 'string' && info.status.trim().toLowerCase() !== 'ok') continue;
    const names = key === 'cursor' ? ['monthly', 'weekly', 'daily', 'session'] : WINDOW_NAMES;
    let best: { used: number; hours: number | null } | null = null;
    for (const win of [...names.map((name) => info[name]), ...(Array.isArray(info.buckets) ? info.buckets : [])]) {
      const hit = usableWindow(win, now);
      if (hit && (!best || hit.used > best.used)) best = hit;
    }
    if (!best) continue;
    const decision = decisionFor(best.used);
    pools[key] = { pool: key, decision, used_pct: best.used, cap_pct: numOrNull(info.cap_pct), hours_to_reset: best.hours, soft_warn: best.used >= CAUTION_AT, reason: usageReason(best.used, decision), ...optionalNum(info.burn_pressure) };
  }
  return pools;
}
/**
 * Raw Orca `account list --json`, `{ accounts: [...] }` or a flat account array → `{ <pool>: TelemetryPool }`.
 * Live `rateLimits` windows win over flat rows; only safe pool ids and numbers ever leave this function.
 */
export function normalizeOrcaAccounts(raw: unknown, now = new Date()): Record<string, TelemetryPool> {
  const at = clock(now), limits = rateLimitMap(raw);
  if (limits) {
    const measured = poolsFromRateLimits(limits, at);
    if (Object.keys(measured).length > 0) return measured;
  }
  const rows = accountRows(raw);
  return rows ? poolsFromAccounts(rows, at) : {};
}
/** A pre-redacted snapshot file: only safe ids and numeric/enum fields are copied, never free text. */
function snapshotPools(raw: unknown): Record<string, TelemetryPool> | null {
  if (!isRecord(raw) || !isRecord(raw.pools)) return null;
  const pools: Record<string, TelemetryPool> = {};
  for (const [key, v] of Object.entries(raw.pools)) {
    if (!isSafePoolId(key) || !isRecord(v)) continue;
    const decision = typeof v.decision === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(v.decision) && !telemetryHasSecret(v.decision) ? v.decision : 'ok';
    remember(pools, { pool: key, decision, used_pct: numOrNull(v.used_pct), cap_pct: numOrNull(v.cap_pct), hours_to_reset: numOrNull(v.hours_to_reset), ...(typeof v.soft_warn === 'boolean' ? { soft_warn: v.soft_warn } : {}), ...optionalNum(v.burn_pressure) });
  }
  return pools;
}

/** `stderr` / `code` 只用于本机归类失败原因（如 `Permission denied`），绝不进入快照。 */
export type OrcaRun = (cmd: string, args: readonly string[]) => Promise<{ ok: boolean; stdout: string; stderr?: string; code?: string | null }>;
export interface OrcaDeps { run?: OrcaRun; now?: Date }
const defaultRun: OrcaRun = (cmd, args) => new Promise((resolve) => {
  try {
    execFile(cmd, args, { shell: false, windowsHide: true, timeout: TIMEOUT_MS, encoding: 'utf8', maxBuffer: 1_048_576 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: !err && typeof stdout === 'string' ? stdout : '', stderr: typeof stderr === 'string' ? stderr : '', code: err ? ((err as NodeJS.ErrnoException).code ?? null) : null });
    }).on('error', () => resolve({ ok: false, stdout: '' }));
  } catch { resolve({ ok: false, stdout: '' }); }
});
/** One path-like word (no spaces, no shell metacharacters, never a flag): `orca`, `tools/orca`, `/opt/tools/orca`. */
const SAFE_COMMAND = /^(?!-)(?:\/?[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-]{1,64}$/, ABS_PATH = /^\/[A-Za-z0-9_./-]{1,256}$/;
/** `orca_command` runs `account list --json` remotely; `quota_snapshot_path` is only ever `cat`-ed. */
function remoteProbes(cfg: HufuConfig, snapshotsOnly: boolean): Array<{ host: string; args: string[] }> {
  const out: Array<{ host: string; args: string[] }> = [];
  const hosts: Partial<Record<string, SshHostSpec | null>> = cfg?.runner?.ssh_hosts ?? {};
  for (const [alias, spec] of Object.entries(hosts)) {
    // A malformed entry is skipped on its own; it never takes the sound probes down with it.
    if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) continue;
    const target = spec.ssh_host?.trim() || alias;
    if (!target || target.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(target)) continue;
    const orca = spec.orca_command?.trim(), snap = spec.quota_snapshot_path?.trim();
    const snapshotCmd = snap && ABS_PATH.test(snap) && !snap.includes('..') ? `cat -- ${snap}` : '';
    const remote = snapshotsOnly ? snapshotCmd : orca && SAFE_COMMAND.test(orca) ? `${orca} account list --json` : snapshotCmd;
    const sshArgs = (spec.ssh_args ?? []).filter((a) => !/[\u0000-\u001f\u007f]/.test(a));
    if (remote) out.push({ host: alias, args: ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5', ...sshArgs, '--', target, remote] });
  }
  return out;
}
export const remoteOrcaProbes = (cfg: HufuConfig): Array<{ host: string; args: string[] }> => remoteProbes(cfg, false);
export const remoteQuotaSnapshotProbes = (cfg: HufuConfig): Array<{ host: string; args: string[] }> => remoteProbes(cfg, true);
/** 远端 `cat` 快照被拒：SSH 回 `Permission denied` 或本地 `EACCES`，只落错误码不落主机别名与路径。 */
export const quotaPermissionDenied = (res: { ok: boolean; code?: string | null; stderr?: string }): boolean => !res.ok && (res.code === 'EACCES' || /permission denied|\bEACCES\b/i.test(res.stderr ?? ''));
const parseJson = (text: string): unknown => { try { return JSON.parse(text.replace(/^\uFEFF/, '').trim()); } catch { return undefined; } };

/**
 * Local `orca account list --json` plus every configured SSH host, merged on the highest water level per
 * pool. Fails open: no Orca, no ssh client, a broken host or a malformed config simply contributes
 * nothing, and the result is an unmetered `{ source: 'builtin-orca', stale: false, pools: {} }`.
 * Never throws, never blocks business.
 */
export async function collectBuiltinOrcaTelemetry(cfg: HufuConfig, deps: OrcaDeps = {}): Promise<TelemetrySnapshot> {
  const pools: Record<string, TelemetryPool> = {};
  let now = new Date(), stale = false, seen = false, permissionDenied = false;
  try {
    now = clock(deps.now ?? now);
    const run = deps.run ?? defaultRun;
    const attempt = (cmd: string, args: readonly string[]): Promise<{ ok: boolean; stdout: string }> => {
      const dead = { ok: false, stdout: '' };
      try { return Promise.resolve(run(cmd, args)).then((r) => ({ ...dead, ...r }), () => dead); } catch { return Promise.resolve(dead); }
    };
    const results = await Promise.all([attempt('orca', ['account', 'list', '--json']), ...remoteOrcaProbes(cfg).map((p) => attempt('ssh', p.args))]);
    for (const res of results) {
      if (!res?.ok) { if (quotaPermissionDenied(res)) permissionDenied = true; continue; }
      const raw = parseJson(res.stdout), snapshot = snapshotPools(raw), measured = snapshot ?? normalizeOrcaAccounts(raw, now);
      if (snapshot && isRecord(raw) && raw.stale === true) stale = true;
      // 只有 Orca 真贡献了可用量口才算「检测到 Orca」；非 JSON / 被脱敏清空的应答仍是无来源。
      if (Object.keys(measured).length) seen = true;
      for (const row of Object.values(measured)) remember(pools, row);
    }
  } catch { /* fails open: whatever was malformed contributes no pool */ }
  return { source: 'builtin-orca', source_label: seen ? 'Orca' : '', stale, checked_at: now.toISOString(), pools, ...(permissionDenied ? { error_code: 'permission_denied' } : {}) };
}

/** 快照遥测刷新：外部 `telemetry.command` 的快照格式（snapshot_meta + pools），来源标签统一在这里落定。 */
const isRecordLike = (v: unknown): Record<string, any> => (isRecord(v) ? (v as Record<string, any>) : {});
const strOr = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
/** 外部 `telemetry.command` 的快照格式（snapshot_meta + pools）。内置 Orca 走 orca-telemetry.ts，不经此处。 */
function parseTelemetry(text: string): TelemetrySnapshot | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>, meta = isRecordLike(obj.snapshot_meta), poolsIn = isRecordLike(obj.pools), pools: Record<string, TelemetryPool> = {};
  for (const [k, rawPool] of Object.entries(poolsIn)) {
    if (!rawPool || typeof rawPool !== 'object' || Array.isArray(rawPool)) continue;
    const v = rawPool as Record<string, unknown>;
    const row: TelemetryPool = { pool: strOr(v.pool, k), decision: strOr(v.decision), used_pct: numOrNull(v.used_pct), cap_pct: numOrNull(v.cap_pct), hours_to_reset: numOrNull(v.hours_to_reset) };
    if (typeof v.soft_warn === 'boolean') row.soft_warn = v.soft_warn;
    if (v.burn_pressure !== undefined) row.burn_pressure = numOrNull(v.burn_pressure);
    if (typeof v.reason === 'string') row.reason = v.reason;
    pools[k] = row;
  }
  return { source: strOr(meta.source) || strOr(obj.source) || 'telemetry', source_label: 'Custom', stale: meta.stale === true || (meta.stale === undefined && obj.stale === true), checked_at: strOr(obj.checked_at) || strOr(obj.checked_at_bj) || new Date().toISOString(), pools };
}
function finishTelemetry(c: Ctx, snap: TelemetrySnapshot | null): void {
  c.telemetryPending = false;
  c.telemetryAt = Date.now();
  c.telemetryCache = snap;
}
/** 只有显式 `telemetry.command === 'builtin'` 才启用内置 Orca；未配置或 `mode === 'off'` 时连 command 都不解析，绝不拉起外部 `orca`。 */
function resolveTelemetryCmd(c: Ctx): { command: string; args: string[]; ttl_ms: number } | null {
  const t = c.cfg.telemetry;
  return t?.command === 'builtin' && t.mode !== 'off' ? t : t?.command && t.mode !== 'off' ? t : null;
}
export function refreshTelemetry(c: Ctx): void {
  if (c.telemetryPending) return;
  const tel = resolveTelemetryCmd(c);
  if (!tel?.command) { if (c.telemetryCache) c.telemetryCache = null; return; }
  const waitMs = c.telemetryCache ? (tel.ttl_ms ?? 60000) : 15000;
  if (c.telemetryAt != null && Date.now() - c.telemetryAt < waitMs) return;
  c.telemetryPending = true;
  const run = () => {
    const liveTel = resolveTelemetryCmd(c);
    if (!liveTel?.command) { finishTelemetry(c, null); return; }
    if (liveTel.command === 'builtin') { void (c.builtinTelemetry ?? collectBuiltinOrcaTelemetry)(c.cfg).then((snap) => finishTelemetry(c, snap), () => finishTelemetry(c, null)); return; }
    try {
      const child = execFile(liveTel.command, liveTel.args, { shell: false, timeout: 10000, windowsHide: true, encoding: 'utf8', env: buildRemoteRunnerEnv(process.env) }, (err, stdout) => {
        if (err) { finishTelemetry(c, null); return; }
        try { finishTelemetry(c, parseTelemetry(typeof stdout === 'string' ? stdout : '')); }
        catch { finishTelemetry(c, null); }
      });
      child.on?.('error', () => finishTelemetry(c, null));
      child.unref?.();
    } catch { finishTelemetry(c, null); }
  };
  const t = setTimeout(run, 50);
  t.unref?.();
}
