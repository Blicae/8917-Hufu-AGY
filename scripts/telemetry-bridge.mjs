#!/usr/bin/env node
/**
 * Optional quota probe with no runtime dependencies.
 * Order: `orca account list --json`, then a caller fallback command, then fail-open `unmetered`.
 * The Orca parser (`normalizeOrcaAccounts`) is shared with the engine through `src/orca-telemetry.ts`.
 * Spawn options stay shell:false, windowsHide:true, and timeout <= 4000ms.
 * Stdout is one TelemetrySnapshot line. Email addresses, tokens, and other secrets are never printed.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSafePoolId, normalizeOrcaAccounts, telemetryHasSecret, telemetryLeakFree } from '../src/orca-telemetry.ts';

export { normalizeOrcaAccounts };

const TIMEOUT_MS = 4000;
const RUN = Object.freeze({ timeout: TIMEOUT_MS, shell: false, windowsHide: true });

const selfPath = fileURLToPath(import.meta.url);
const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectRun = entryPath !== '' && path.resolve(selfPath).toLowerCase() === entryPath.toLowerCase();

function clock(now) {
  return now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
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
  if (!cleaned || !telemetryLeakFree(cleaned)) return '';
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

function unmetered(now) {
  return { source: 'unmetered', stale: false, checked_at: clock(now).toISOString(), pools: {} };
}

function publish(snap, now) {
  try {
    const text = JSON.stringify(snap);
    if (!text || !telemetryLeakFree(text)) return unmetered(now);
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
  if (telemetryHasSecret(id)) return '';
  return id;
}

function strictDecision(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(id) || telemetryHasSecret(id)) return '';
  return id;
}

function strictCheckedAt(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) return '';
  return Number.isNaN(Date.parse(trimmed)) ? '' : trimmed;
}

function strictQuotaField(value, key) {
  if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, key)) return undefined;
  const raw = value[key];
  if (raw === null) return null;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function acceptSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = safeSource(raw.source);
  if (!source || typeof raw.stale !== 'boolean') return null;
  const checked_at = strictCheckedAt(raw.checked_at);
  if (!checked_at) return null;
  const poolsIn = raw.pools;
  if (!poolsIn || typeof poolsIn !== 'object' || Array.isArray(poolsIn)) return null;
  /** @type {Record<string, { pool: string, decision: string, used_pct: number | null, cap_pct: number | null, hours_to_reset: number | null, soft_warn?: boolean, burn_pressure?: number | null, reason?: string }>} */
  const pools = {};
  let incomplete = 0;
  for (const [key, value] of Object.entries(poolsIn)) {
    if (!isSafePoolId(key)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      incomplete += 1;
      continue;
    }
    const poolName = typeof value.pool === 'string' && isSafePoolId(value.pool.trim()) ? value.pool.trim() : '';
    const decision = strictDecision(value.decision);
    const used = strictQuotaField(value, 'used_pct');
    const cap = strictQuotaField(value, 'cap_pct');
    const hours = strictQuotaField(value, 'hours_to_reset');
    // Fallback snapshots must provide valid source, stale, checked_at, pool, decision, and numeric/null quota fields.
    if (!poolName || !decision || used === undefined || cap === undefined || hours === undefined) {
      incomplete += 1;
      continue;
    }
    /** @type {{ pool: string, decision: string, used_pct: number | null, cap_pct: number | null, hours_to_reset: number | null, soft_warn?: boolean, burn_pressure?: number | null, reason?: string }} */
    const row = {
      pool: poolName,
      decision,
      used_pct: used,
      cap_pct: cap,
      hours_to_reset: hours,
    };
    if (typeof value.soft_warn === 'boolean') row.soft_warn = value.soft_warn;
    if (Object.prototype.hasOwnProperty.call(value, 'burn_pressure')) {
      const bp = strictQuotaField(value, 'burn_pressure');
      if (bp === undefined) {
        incomplete += 1;
        continue;
      }
      row.burn_pressure = bp;
    }
    const reason = redactText(value.reason, 200);
    if (reason) row.reason = reason;
    pools[key] = row;
  }
  if (incomplete > 0) return null;
  return {
    source,
    stale: raw.stale,
    checked_at,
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
