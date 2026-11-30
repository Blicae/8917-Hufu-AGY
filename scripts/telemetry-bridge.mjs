#!/usr/bin/env node
/**
 * Optional quota probe with no runtime dependencies.
 * Order: `orca account list --json`, then a caller fallback command, then fail-open `unmetered`.
 * Live Orca JSON is `{ result: { rateLimits: { <pool>: { weekly|monthly|session: { usedPercent, resetsAt } } } } }`.
 * Flat account arrays stay supported. Spawn options stay shell:false, windowsHide:true, and timeout <= 4000ms.
 * Stdout is one TelemetrySnapshot line. Email addresses, tokens, and other secrets are never printed.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TIMEOUT_MS = 4000;
const BLOCKED_AT = 95;
const CAUTION_AT = 80;
const RUN = Object.freeze({ timeout: TIMEOUT_MS, shell: false, windowsHide: true });
const RESERVED = new Set(['__proto__', 'prototype', 'constructor']);
const WINDOW_NAMES = ['weekly', 'monthly', 'daily', 'session'];
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PREFIX_RE = /[A-Za-z0-9_-]*(?:sk|rk|pk|ghp|gho|github_pat|xox[baprs]|AKIA|ya29|glpat|gldt|glrt|AIza)[_-][A-Za-z0-9_-]{6,}/i;
const BEARER_RE = /(?:authorization:\s*)?bearer\s+[A-Za-z0-9._~+/=-]{6,}/i;
const JWT_RE = /[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/;
const SECRET_WORD_RE = /credential|password|secret|api[-_]?key|bearer|token/i;

const selfPath = fileURLToPath(import.meta.url);
const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectRun = entryPath !== '' && path.resolve(selfPath).toLowerCase() === entryPath.toLowerCase();

function clock(now) {
  return now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
}

function numOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function isOpaqueLabel(id) {
  return id.length >= 20 && !/[._]/.test(id);
}

function hasSecretMaterial(id) {
  return SECRET_WORD_RE.test(id) || EMAIL_RE.test(id) || PREFIX_RE.test(id) || BEARER_RE.test(id) || JWT_RE.test(id) || isOpaqueLabel(id);
}

function isSafePoolId(value) {
  if (typeof value !== 'string') return false;
  const id = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/.test(id)) return false;
  if (RESERVED.has(id)) return false;
  if (/(?:^|[_.:-])(?:sk|rk|pk|ghp|gho|github|xox|akia|ya29)[_.:-]/i.test(id)) return false;
  if (hasSecretMaterial(id)) return false;
  return true;
}

function decisionFor(used) {
  if (used == null) return 'ok';
  if (used >= BLOCKED_AT) return 'blocked';
  if (used >= CAUTION_AT) return 'caution';
  return 'ok';
}

function usageReason(used, decision) {
  if (used == null) return 'usage_unknown';
  if (decision === 'blocked') return 'used_pct>=95';
  if (decision === 'caution') return 'used_pct>=80';
  return 'within_budget';
}

function epochMs(value) {
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n)) return NaN;
  if (n > 1e12) return n;
  if (n > 1e9) return n * 1000;
  return NaN;
}

function hoursUntil(resetAt, now) {
  if (typeof resetAt === 'number' || (typeof resetAt === 'string' && /^-?\d+(?:\.\d+)?$/.test(resetAt.trim()))) {
    const stamp = epochMs(resetAt);
    if (!Number.isFinite(stamp)) return null;
    const hours = (stamp - now.getTime()) / 3_600_000;
    return Number.isFinite(hours) ? Math.round(hours * 100) / 100 : null;
  }
  if (typeof resetAt !== 'string' || resetAt.trim() === '') return null;
  const stamp = Date.parse(resetAt.trim());
  if (!Number.isFinite(stamp)) return null;
  const hours = (stamp - now.getTime()) / 3_600_000;
  return Number.isFinite(hours) ? Math.round(hours * 100) / 100 : null;
}

function accountRows(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.accounts)) return raw.accounts;
  return null;
}

function looksLikeLimit(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (WINDOW_NAMES.some((name) => value[name] && typeof value[name] === 'object')) return true;
  if (Array.isArray(value.buckets) && value.buckets.length > 0) return true;
  return numOrNull(value.usedPercent ?? value.used_pct) != null;
}

function isRateLimitMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).some(looksLikeLimit);
}

function rateLimitMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (isRateLimitMap(raw.rateLimits)) return raw.rateLimits;
  const result = raw.result;
  if (result && typeof result === 'object' && !Array.isArray(result) && isRateLimitMap(result.rateLimits)) return result.rateLimits;
  if (!Array.isArray(raw.accounts) && isRateLimitMap(raw)) return raw;
  return null;
}

function poolKey(account) {
  for (const candidate of [account.pool, account.provider]) {
    if (typeof candidate !== 'string') continue;
    const id = candidate.trim();
    if (isSafePoolId(id)) return id;
  }
  return '';
}

function leakFree(text) {
  return !EMAIL_RE.test(text) && !PREFIX_RE.test(text) && !BEARER_RE.test(text) && !JWT_RE.test(text);
}

function redactText(value, max) {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted]')
    .replace(/[A-Za-z0-9_-]*(?:sk|rk|pk|ghp|gho|github_pat|xox[baprs]|AKIA|ya29|glpat|gldt|glrt|AIza)[_-][A-Za-z0-9_-]{6,}/gi, '[redacted]')
    .replace(/(?:authorization:\s*)?bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, '[redacted]')
    .replace(/[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[redacted]')
    .replace(/[\u0000-\u001f]+/g, ' ')
    .trim();
  if (!cleaned || !leakFree(cleaned)) return '';
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

function remember(pools, key, row, used) {
  const prev = pools[key];
  if (!prev || (used != null && (prev.used_pct == null || used > prev.used_pct))) pools[key] = row;
}

function poolsFromAccounts(rows, now) {
  /** @type {Record<string, { pool: string, decision: string, used_pct: number | null, cap_pct: number | null, hours_to_reset: number | null, soft_warn: boolean, burn_pressure?: number, reason: string }>} */
  const pools = {};
  for (const account of rows) {
    if (!account || typeof account !== 'object' || Array.isArray(account)) continue;
    const key = poolKey(account);
    if (!key) continue;
    const used = numOrNull(account.used_pct ?? account.usedPercent);
    const decision = decisionFor(used);
    const row = {
      pool: key,
      decision,
      used_pct: used,
      cap_pct: numOrNull(account.cap_pct),
      hours_to_reset: numOrNull(account.hours_to_reset) ?? hoursUntil(account.reset_at ?? account.resetsAt, now),
      soft_warn: used != null && used >= CAUTION_AT,
      reason: usageReason(used, decision),
    };
    const burn = numOrNull(account.burn_pressure);
    if (burn != null) row.burn_pressure = burn;
    remember(pools, key, row, used);
  }
  return pools;
}

function windowReset(win) {
  if (!win || typeof win !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(win, 'resetsAt')) return win.resetsAt;
  if (Object.prototype.hasOwnProperty.call(win, 'reset_at')) return win.reset_at;
  if (Object.prototype.hasOwnProperty.call(win, 'resetAt')) return win.resetAt;
  return undefined;
}

function usableWindow(win, now) {
  if (!win || typeof win !== 'object' || Array.isArray(win)) return null;
  const used = numOrNull(win.usedPercent ?? win.used_pct);
  if (used == null) return null;
  const reset = windowReset(win);
  const hours = reset == null || reset === '' ? null : hoursUntil(reset, now);
  if (hours != null && hours <= 0) return null;
  return { used, hours };
}

function poolsFromRateLimits(map, now) {
  /** @type {Record<string, { pool: string, decision: string, used_pct: number | null, cap_pct: number | null, hours_to_reset: number | null, soft_warn: boolean, burn_pressure?: number, reason: string }>} */
  const pools = {};
  for (const [key, info] of Object.entries(map)) {
    if (!isSafePoolId(key) || !info || typeof info !== 'object' || Array.isArray(info)) continue;
    if (typeof info.status === 'string' && info.status.trim().toLowerCase() !== 'ok') continue;
    const names = key === 'cursor' ? ['monthly', 'weekly', 'daily', 'session'] : WINDOW_NAMES;
    /** @type {{ used: number, hours: number | null } | null} */
    let best = null;
    for (const name of names) {
      const hit = usableWindow(info[name], now);
      if (hit && (!best || hit.used > best.used)) best = hit;
    }
    if (Array.isArray(info.buckets)) {
      for (const bucket of info.buckets) {
        const hit = usableWindow(bucket, now);
        if (hit && (!best || hit.used > best.used)) best = hit;
      }
    }
    if (!best) continue;
    const decision = decisionFor(best.used);
    const row = {
      pool: key,
      decision,
      used_pct: best.used,
      cap_pct: numOrNull(info.cap_pct),
      hours_to_reset: best.hours,
      soft_warn: best.used >= CAUTION_AT,
      reason: usageReason(best.used, decision),
    };
    const burn = numOrNull(info.burn_pressure);
    if (burn != null) row.burn_pressure = burn;
    pools[key] = row;
  }
  return pools;
}

/**
 * @param {unknown} raw Orca `account list --json`, `{ accounts: [...] }`, or a flat account array.
 * @param {Date} [now] Clock used to turn `resetsAt` / `reset_at` into `hours_to_reset`.
 */
export function normalizeOrcaAccounts(raw, now = new Date()) {
  const at = clock(now);
  const limits = rateLimitMap(raw);
  if (limits) {
    const measured = poolsFromRateLimits(limits, at);
    if (Object.keys(measured).length > 0) return measured;
  }
  const rows = accountRows(raw);
  if (rows) return poolsFromAccounts(rows, at);
  return {};
}

function unmetered(now) {
  return { source: 'unmetered', stale: false, checked_at: clock(now).toISOString(), pools: {} };
}

function publish(snap, now) {
  try {
    const text = JSON.stringify(snap);
    if (!text || !leakFree(text)) return unmetered(now);
    return snap;
  } catch {
    return unmetered(now);
  }
}

function parseJson(text) {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return undefined;
  try { return JSON.parse(trimmed); } catch { return undefined; }
}

function safeSource(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!/^[A-Za-z][A-Za-z0-9._:-]{0,31}$/.test(id)) return '';
  if (hasSecretMaterial(id)) return '';
  return id;
}

function safeDecision(value, used) {
  if (typeof value === 'string') {
    const id = value.trim();
    if (/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(id) && !hasSecretMaterial(id)) return id;
  }
  return decisionFor(used);
}

function checkedAt(value, now) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) return trimmed;
  }
  return clock(now).toISOString();
}

function quotaField(value, key) {
  if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, key)) return undefined;
  if (value[key] === null) return null;
  const parsed = numOrNull(value[key]);
  return parsed === null ? undefined : parsed;
}

function acceptSnapshot(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const poolsIn = raw.pools;
  if (!poolsIn || typeof poolsIn !== 'object' || Array.isArray(poolsIn)) return null;
  const meta = raw.snapshot_meta && typeof raw.snapshot_meta === 'object' && !Array.isArray(raw.snapshot_meta) ? raw.snapshot_meta : {};
  /** @type {Record<string, { pool: string, decision: string, used_pct: number | null, cap_pct: number | null, hours_to_reset: number | null, soft_warn?: boolean, burn_pressure?: number | null, reason?: string }>} */
  const pools = {};
  let complete = 0;
  let incomplete = 0;
  for (const [key, value] of Object.entries(poolsIn)) {
    if (!isSafePoolId(key)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      incomplete += 1;
      continue;
    }
    const used = quotaField(value, 'used_pct');
    const cap = quotaField(value, 'cap_pct');
    const hours = quotaField(value, 'hours_to_reset');
    // Missing quota fields must not be invented. A lone decision such as DENY is a hard cap upstream.
    if (used === undefined || cap === undefined || hours === undefined) {
      incomplete += 1;
      continue;
    }
    const decision = typeof value.decision === 'string' && value.decision.trim() !== ''
      ? safeDecision(value.decision, used)
      : decisionFor(used);
    /** @type {{ pool: string, decision: string, used_pct: number | null, cap_pct: number | null, hours_to_reset: number | null, soft_warn?: boolean, burn_pressure?: number | null, reason?: string }} */
    const row = {
      pool: typeof value.pool === 'string' && isSafePoolId(value.pool.trim()) ? value.pool.trim() : key,
      decision,
      used_pct: used,
      cap_pct: cap,
      hours_to_reset: hours,
    };
    if (typeof value.soft_warn === 'boolean') row.soft_warn = value.soft_warn;
    if (Object.prototype.hasOwnProperty.call(value, 'burn_pressure')) row.burn_pressure = numOrNull(value.burn_pressure);
    const reason = redactText(value.reason, 200);
    if (reason) row.reason = reason;
    pools[key] = row;
    complete += 1;
  }
  if (complete === 0 && incomplete > 0) return null;
  return {
    source: safeSource(raw.source) || safeSource(meta.source) || 'fallback',
    stale: typeof raw.stale === 'boolean' ? raw.stale : meta.stale === true,
    checked_at: checkedAt(raw.checked_at, now),
    pools,
  };
}

function resolveFallback(argv, env) {
  let cmd = '';
  /** @type {string[]} */
  const args = [];
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const token = list[i];
    if (token === '--fallback-cmd') {
      const next = list[i + 1];
      if (typeof next === 'string' && next !== '' && !next.startsWith('--')) {
        cmd = next;
        i += 1;
      }
      continue;
    }
    if (token === '--fallback-arg') {
      const next = list[i + 1];
      if (typeof next === 'string') {
        args.push(next);
        i += 1;
      }
    }
  }
  const envCmd = env && typeof env.HUFU_TELEMETRY_FALLBACK_CMD === 'string' ? env.HUFU_TELEMETRY_FALLBACK_CMD.trim() : '';
  const chosen = cmd || envCmd;
  if (!chosen || /[\0\r\n]/.test(chosen)) return null;
  return { cmd: chosen, args: args.filter((arg) => !arg.includes('\0')) };
}

function defaultRunner(command, args) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const fail = { code: 1, stdout: '', stderr: '' };
    try {
      const child = execFile(command, args, {
        shell: false,
        windowsHide: true,
        timeout: TIMEOUT_MS,
        encoding: 'utf8',
        maxBuffer: 1_048_576,
      }, (err, stdout) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        finish({ code, stdout: code === 0 && typeof stdout === 'string' ? stdout : '', stderr: '' });
      });
      child.on('error', () => finish(fail));
    } catch {
      finish(fail);
    }
  });
}

async function runProbe(runner, command, args) {
  try {
    const result = await runner(command, args, RUN);
    if (!result || result.code !== 0 || typeof result.stdout !== 'string') return undefined;
    return parseJson(result.stdout);
  } catch {
    return undefined;
  }
}

/**
 * @param {{ runner?: Function, argv?: string[], env?: Record<string, string | undefined>, now?: Date }} [opts]
 */
export async function collectTelemetry(opts = {}) {
  const now = clock(opts.now);
  try {
    const runner = typeof opts.runner === 'function' ? opts.runner : defaultRunner;
    const argv = Array.isArray(opts.argv) ? opts.argv : process.argv.slice(2);
    const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
    const orcaRaw = await runProbe(runner, 'orca', ['account', 'list', '--json']);
    if (orcaRaw !== undefined) {
      const pools = normalizeOrcaAccounts(orcaRaw, now);
      if (Object.keys(pools).length > 0) return publish({ source: 'orca', stale: false, checked_at: now.toISOString(), pools }, now);
    }
    const fallback = resolveFallback(argv, env);
    if (fallback) {
      const raw = await runProbe(runner, fallback.cmd, fallback.args);
      const snap = raw === undefined ? null : acceptSnapshot(raw, now);
      if (snap) return publish(snap, now);
    }
    return unmetered(now);
  } catch {
    return unmetered(now);
  }
}

function emit(snap) {
  try { process.stdout.write(`${JSON.stringify(snap)}\n`); } catch { /* closed pipe must not surface */ }
}

async function main() {
  emit(await collectTelemetry());
}

if (isDirectRun) {
  main().then(() => { process.exitCode = 0; }).catch(() => {
    emit(unmetered(new Date()));
    process.exitCode = 0;
  });
}
