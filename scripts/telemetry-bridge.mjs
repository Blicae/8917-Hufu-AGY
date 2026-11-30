#!/usr/bin/env node
/**
 * Optional quota probe with no runtime dependencies.
 * Order: `orca account list --json`, then a caller fallback command, then fail-open `unmetered`.
 * Spawn options stay shell:false, windowsHide:true, and timeout <= 4000ms.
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
const SECRET_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|[A-Za-z0-9_-]*(?:sk|rk|pk|ghp|gho|github_pat|xox[baprs]|AKIA|ya29)[_-][A-Za-z0-9_-]{6,}/i;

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

function isSafePoolId(value) {
  if (typeof value !== 'string') return false;
  const id = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id)) return false;
  if (RESERVED.has(id)) return false;
  if (/(?:^|[_.:-])(?:sk|rk|pk|ghp|gho|github|xox|akia|ya29)[_.:-]/i.test(id)) return false;
  if (id.length >= 32 && !/[._]/.test(id)) return false;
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

function hoursUntil(resetAt, now) {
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

function poolKey(account) {
  for (const candidate of [account.pool, account.provider]) {
    if (typeof candidate !== 'string') continue;
    const id = candidate.trim();
    if (isSafePoolId(id)) return id;
  }
  return '';
}

function leakFree(text) {
  return !SECRET_TEXT.test(text);
}

function redactText(value, max) {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted]')
    .replace(/[A-Za-z0-9_-]*(?:sk|rk|pk|ghp|gho|github_pat|xox[baprs]|AKIA|ya29)[_-][A-Za-z0-9_-]{6,}/gi, '[redacted]')
    .replace(/[\u0000-\u001f]+/g, ' ')
    .trim();
  if (!cleaned || !leakFree(cleaned)) return '';
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

/**
 * @param {unknown} raw Array of accounts, or `{ accounts: [...] }`.
 * @param {Date} [now] Clock used to turn `reset_at` into `hours_to_reset`.
 */
export function normalizeOrcaAccounts(raw, now = new Date()) {
  const at = clock(now);
  const rows = accountRows(raw);
  /** @type {Record<string, { pool: string, decision: string, used_pct: number | null, cap_pct: number | null, hours_to_reset: number | null, soft_warn: boolean, burn_pressure?: number, reason: string }>} */
  const pools = {};
  if (!rows) return pools;
  for (const account of rows) {
    if (!account || typeof account !== 'object' || Array.isArray(account)) continue;
    const key = poolKey(account);
    if (!key) continue;
    const used = numOrNull(account.used_pct);
    const row = {
      pool: key,
      decision: decisionFor(used),
      used_pct: used,
      cap_pct: numOrNull(account.cap_pct),
      hours_to_reset: numOrNull(account.hours_to_reset) ?? hoursUntil(account.reset_at, at),
      soft_warn: used != null && used >= CAUTION_AT,
      reason: usageReason(used, decisionFor(used)),
    };
    const burn = numOrNull(account.burn_pressure);
    if (burn != null) row.burn_pressure = burn;
    const prev = pools[key];
    if (!prev || (used != null && (prev.used_pct == null || used > prev.used_pct))) pools[key] = row;
  }
  return pools;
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
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9._:-]{0,63}$/.test(value.trim()) ? value.trim() : '';
}

function safeDecision(value, used) {
  if (typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,39}$/.test(value.trim())) return value.trim();
  return decisionFor(used);
}

function checkedAt(value, now) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) return trimmed;
  }
  return clock(now).toISOString();
}

function acceptSnapshot(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const poolsIn = raw.pools;
  if (!poolsIn || typeof poolsIn !== 'object' || Array.isArray(poolsIn)) return null;
  const meta = raw.snapshot_meta && typeof raw.snapshot_meta === 'object' && !Array.isArray(raw.snapshot_meta) ? raw.snapshot_meta : {};
  /** @type {Record<string, { pool: string, decision: string, used_pct: number | null, cap_pct: number | null, hours_to_reset: number | null, soft_warn?: boolean, burn_pressure?: number | null, reason?: string }>} */
  const pools = {};
  for (const [key, value] of Object.entries(poolsIn)) {
    if (!isSafePoolId(key)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const used = numOrNull(value.used_pct);
    /** @type {{ pool: string, decision: string, used_pct: number | null, cap_pct: number | null, hours_to_reset: number | null, soft_warn?: boolean, burn_pressure?: number | null, reason?: string }} */
    const row = {
      pool: isSafePoolId(value.pool) ? value.pool.trim() : key,
      decision: safeDecision(value.decision, used),
      used_pct: used,
      cap_pct: numOrNull(value.cap_pct),
      hours_to_reset: numOrNull(value.hours_to_reset),
    };
    if (typeof value.soft_warn === 'boolean') row.soft_warn = value.soft_warn;
    if (Object.prototype.hasOwnProperty.call(value, 'burn_pressure')) row.burn_pressure = numOrNull(value.burn_pressure);
    const reason = redactText(value.reason, 200);
    if (reason) row.reason = reason;
    pools[key] = row;
  }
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
