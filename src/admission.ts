import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AdmissionConfig, AdmissionDecision, HostHealthSnapshot } from './types.ts';

const GIB = 1024 ** 3, WINDOW_MS = 60_000;
const round1 = (n: number): number => Math.round(n * 10) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;

function availMemBytes(): number {
  if (process.platform === 'linux') {
    try { const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+)\s+kB$/m); if (m?.[1]) return Number(m[1]) * 1024; } catch {}
  } else if (process.platform === 'darwin') {
    try {
      const out = execFileSync('vm_stat', [], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 1500 });
      const ps = Number(out.match(/page size of (\d+) bytes/i)?.[1] ?? 4096);
      let pages = 0;
      for (const key of ['Pages free', 'Pages inactive', 'Pages speculative', 'Pages purgeable']) {
        const m = out.match(new RegExp(`^${key}:\\s+(\\d+)`, 'mi')); if (m?.[1]) pages += Number(m[1]);
      }
      if (pages > 0 && ps > 0) return pages * ps;
    } catch {}
  }
  return os.freemem();
}

function diskOf(dir: string): { avail: number; usedPct: number } {
  let cur = path.resolve(dir);
  try {
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(cur)) {
        const st = fs.statfsSync(cur), bsize = Number(st.bsize), total = Number(st.blocks) * bsize, avail = Number(st.bavail) * bsize;
        return { avail: round1(Math.max(0, avail) / GIB), usedPct: total > 0 ? Math.min(100, Math.max(0, round1(((total - avail) / total) * 100))) : 0 };
      }
      const parent = path.dirname(cur); if (parent === cur) break; cur = parent;
    }
  } catch {}
  return { avail: 0, usedPct: 100 };
}

export function evaluateAdmission(probe: HostHealthSnapshot | null, cfg: AdmissionConfig | undefined, ctx: { inFlight: number; roleInFlight?: number; role: 'impl' | 'review'; recent429: number }): AdmissionDecision {
  const paceMs = Math.max(1000, Math.min(60000, Number(cfg?.pace_interval_ms) || 6000));
  const reviewMax = cfg?.max_review_concurrency;
  const split = typeof reviewMax === 'number' && Number.isInteger(reviewMax) && reviewMax >= 1;
  const roleInFlight = ctx.roleInFlight ?? ctx.inFlight;
  const capUsed = split ? roleInFlight : ctx.inFlight;
  const cap = ctx.role === 'review' && split ? reviewMax : cfg?.max_concurrency;
  const maxConc = typeof cap === 'number' && Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : null;
  const est = ctx.role === 'review' ? Math.max(0.25, Number(cfg?.est_mem_per_review_gib) || 0.5) : Math.max(0.25, Number(cfg?.est_mem_per_ticket_gib) || 0.8);
  const burst = Math.min(16, Math.max(1, Number(cfg?.burst_step) || Math.min(8, Math.max(2, Math.floor((probe?.cpu_cores || 4) / 2)))));
  const red = (reason: string): AdmissionDecision => ({ zone: 'red', allowCount: 0, headroom: 0, paceMs, reason });
  const warmFloor = (ctx.role === 'review' ? roleInFlight : ctx.inFlight) === 0 ? 1 : 0;
  const yellow = (reason: string, allowCount = warmFloor): AdmissionDecision => ({ zone: 'yellow', allowCount, headroom: 0, paceMs, reason });

  if (cfg?.enabled === false || probe === null) {
    if (ctx.recent429 >= 3) return red('api_429_backoff');
    if (maxConc != null && capUsed >= maxConc) return red('max_concurrency_reached');
    return { zone: 'green', allowCount: maxConc != null ? Math.min(burst, maxConc - capUsed) : burst, headroom: burst, paceMs, reason: cfg?.enabled === false ? 'admission_disabled' : 'probe_unavailable' };
  }
  const memReserve = typeof cfg?.mem_reserve_gib === 'number' && cfg.mem_reserve_gib >= 0 ? cfg.mem_reserve_gib : Math.min(4, Math.max(2, Math.round(probe.mem_total_gib * 0.1 * 10) / 10));
  if (maxConc != null && capUsed >= maxConc) return red('max_concurrency_reached');
  if (ctx.recent429 >= 3) return red('api_429_backoff');
  if (probe.disk_avail_gib < 15 || probe.disk_used_pct >= 90) return red('disk_low');
  if (probe.load_ratio != null && probe.load_ratio >= 2.0) return red('load_high');
  if (probe.mem_avail_gib < memReserve) return red('mem_low');
  if (ctx.recent429 >= 1) return yellow('api_429_caution', ctx.inFlight === 0 ? 1 : 0);

  const headroom = Math.max(0, Math.floor((probe.mem_avail_gib - memReserve) / est));
  const capLeft = maxConc != null ? maxConc - capUsed : Infinity;
  if (probe.mem_avail_gib < memReserve + est * 2) {
    return { zone: 'yellow', allowCount: Math.min(burst, capLeft, Math.max(warmFloor, Math.min(2, Math.max(0, headroom - ctx.inFlight)))), headroom, paceMs, reason: 'mem_warm' };
  }
  if (probe.load_ratio != null && probe.load_ratio >= 1.3) return yellow('load_warm');
  if (probe.disk_used_pct >= 85) return yellow('disk_warm');
  const allowCount = Math.min(burst, headroom, capLeft);
  return { zone: allowCount > 0 ? 'green' : 'yellow', allowCount, headroom, paceMs, reason: allowCount > 0 ? 'healthy' : 'headroom_full' };
}

export function probeLocalHost(dir: string, host = 'local', inFlight = 0, recent429 = 0): HostHealthSnapshot {
  const total = os.totalmem(), free = availMemBytes(), cores = os.cpus().length || 1, disk = diskOf(dir);
  const load1 = process.platform !== 'win32' ? (os.loadavg()[0] ?? 0) : null;
  const snap: HostHealthSnapshot = {
    host, sampled_at: new Date().toISOString(), mem_total_gib: round1(total / GIB), mem_avail_gib: round1(free / GIB),
    mem_used_pct: total > 0 ? round1(((total - free) / total) * 100) : 0, cpu_cores: cores, load1,
    load_ratio: load1 !== null ? round2(load1 / cores) : null, disk_avail_gib: disk.avail, disk_used_pct: disk.usedPct,
    in_flight: inFlight, recent_429_count_60s: recent429, zone: 'green',
  };
  const dec = evaluateAdmission(snap, undefined, { inFlight, role: 'impl', recent429 });
  snap.zone = dec.zone; snap.reason = dec.reason;
  return snap;
}

export class Recent429Tracker {
  private readonly hits = new Map<string, number[]>();
  private prune(arr: number[], now: number): number[] { return arr.filter((t) => now - t < WINDOW_MS); }
  record(executor: string, now = Date.now()): void { const arr = this.hits.get(executor) ?? []; arr.push(now); this.hits.set(executor, this.prune(arr, now)); }
  count(executor: string, now = Date.now()): number {
    const arr = this.prune(this.hits.get(executor) ?? [], now);
    if (arr.length) this.hits.set(executor, arr); else this.hits.delete(executor);
    return arr.length;
  }
  totalCount(now = Date.now()): number { let n = 0; for (const ex of [...this.hits.keys()]) n += this.count(ex, now); return n; }
}
