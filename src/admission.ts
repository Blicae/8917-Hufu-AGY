import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AdmissionConfig, AdmissionDecision, HostHealthSnapshot } from './types.ts';

function availMemBytes(): number {
  if (process.platform === 'linux') {
    try {
      const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+)\s+kB$/m);
      if (m?.[1]) return Number(m[1]) * 1024;
    } catch { /* fallback to os.freemem */ }
  } else if (process.platform === 'darwin') {
    try {
      const out = execFileSync('vm_stat', [], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 1500 });
      const ps = Number(out.match(/page size of (\d+) bytes/i)?.[1] ?? 4096);
      let pages = 0;
      for (const key of ['Pages free', 'Pages inactive', 'Pages speculative', 'Pages purgeable']) {
        const m = out.match(new RegExp(`^${key}:\\s+(\\d+)`, 'mi'));
        if (m?.[1]) pages += Number(m[1]);
      }
      if (pages > 0 && ps > 0) return pages * ps;
    } catch { /* fallback to os.freemem */ }
  }
  return os.freemem();
}

const GIB = 1024 ** 3;
const WINDOW_MS = 60_000;
const round1 = (n: number): number => Math.round(n * 10) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;

function diskOf(dir: string): { avail: number; usedPct: number } {
  let cur = path.resolve(dir);
  try {
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(cur)) {
        const st = fs.statfsSync(cur);
        const bsize = Number(st.bsize);
        const total = Number(st.blocks) * bsize;
        const avail = Number(st.bavail) * bsize;
        const usedPct = total > 0 ? Math.min(100, Math.max(0, round1(((total - avail) / total) * 100))) : 0;
        return { avail: round1(Math.max(0, avail) / GIB), usedPct };
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch { /* statfs unavailable — treat the volume as full so dispatch stops */ }
  return { avail: 0, usedPct: 100 };
}

export function evaluateAdmission(
  probe: HostHealthSnapshot | null,
  cfg: AdmissionConfig | undefined,
  ctx: { inFlight: number; role: 'impl' | 'review'; recent429: number },
): AdmissionDecision {
  const paceMs = Math.max(1000, Math.min(60000, Number(cfg?.pace_interval_ms) || 6000));
  const maxConc = typeof cfg?.max_concurrency === 'number' && Number.isFinite(cfg.max_concurrency) && cfg.max_concurrency >= 1
    ? Math.floor(cfg.max_concurrency) : null;
  const est = ctx.role === 'review'
    ? Math.max(0.25, Number(cfg?.est_mem_per_review_gib) || 0.5)
    : Math.max(0.25, Number(cfg?.est_mem_per_ticket_gib) || 0.8);
  const cores = probe?.cpu_cores || 4;
  const defaultBurst = Math.min(8, Math.max(2, Math.floor(cores / 2)));
  const burst = Math.min(16, Math.max(1, Number(cfg?.burst_step) || defaultBurst));
  const red = (reason: string): AdmissionDecision => ({ zone: 'red', allowCount: 0, headroom: 0, paceMs, reason });
  const yellow = (reason: string): AdmissionDecision => ({
    zone: 'yellow', allowCount: ctx.inFlight === 0 ? 1 : 0, headroom: 0, paceMs, reason,
  });

  if (cfg?.enabled === false || probe === null) {
    if (ctx.recent429 >= 3) return red('api_429_backoff');
    if (maxConc != null && ctx.inFlight >= maxConc) return red('max_concurrency_reached');
    return {
      zone: 'green',
      allowCount: maxConc != null ? Math.min(burst, Math.max(0, maxConc - ctx.inFlight)) : burst,
      headroom: burst,
      paceMs,
      reason: cfg?.enabled === false ? 'admission_disabled' : 'probe_unavailable',
    };
  }

  const memReserve = typeof cfg?.mem_reserve_gib === 'number' && cfg.mem_reserve_gib >= 0
    ? cfg.mem_reserve_gib
    : Math.min(4, Math.max(2, Math.round(probe.mem_total_gib * 0.1 * 10) / 10));

  if (maxConc != null && ctx.inFlight >= maxConc) return red('max_concurrency_reached');
  if (ctx.recent429 >= 3) return red('api_429_backoff');
  if (probe.disk_avail_gib < 15 || probe.disk_used_pct >= 90) return red('disk_low');
  if (probe.load_ratio != null && probe.load_ratio >= 2.0) return red('load_high');
  if (probe.mem_avail_gib < memReserve) return red('mem_low');

  if (ctx.recent429 >= 1) return yellow('api_429_caution');

  const headroom = Math.max(0, Math.floor((probe.mem_avail_gib - memReserve) / est));
  const capLeft = maxConc != null ? Math.max(0, maxConc - ctx.inFlight) : Infinity;
  if (probe.mem_avail_gib < memReserve + est * 2) {
    const allowCount = Math.min(
      burst,
      capLeft,
      Math.max(ctx.inFlight === 0 ? 1 : 0, Math.min(2, Math.max(0, headroom - ctx.inFlight))),
    );
    return { zone: 'yellow', allowCount, headroom, paceMs, reason: 'mem_warm' };
  }
  if (probe.load_ratio != null && probe.load_ratio >= 1.3) return yellow('load_warm');
  if (probe.disk_used_pct >= 85) return yellow('disk_warm');

  const allowCount = Math.min(burst, headroom, capLeft);
  return {
    zone: allowCount > 0 ? 'green' : 'yellow',
    allowCount,
    headroom,
    paceMs,
    reason: allowCount > 0 ? 'healthy' : 'headroom_full',
  };
}

/** Local host probe. Windows `os.loadavg()` is hard-wired to `[0,0,0]`, so load stays null there. */
export function probeLocalHost(dir: string, host = 'local', inFlight = 0, recent429 = 0): HostHealthSnapshot {
  const total = os.totalmem();
  const free = availMemBytes();
  const cores = os.cpus().length || 1;
  const disk = diskOf(dir);
  let load1: number | null = null;
  let loadRatio: number | null = null;
  if (process.platform !== 'win32') {
    load1 = os.loadavg()[0] ?? 0;
    loadRatio = round2(load1 / cores);
  }
  const snap: HostHealthSnapshot = {
    host,
    sampled_at: new Date().toISOString(),
    mem_total_gib: round1(total / GIB),
    mem_avail_gib: round1(free / GIB),
    mem_used_pct: total > 0 ? round1(((total - free) / total) * 100) : 0,
    cpu_cores: cores,
    load1,
    load_ratio: loadRatio,
    disk_avail_gib: disk.avail,
    disk_used_pct: disk.usedPct,
    in_flight: inFlight,
    recent_429_count_60s: recent429,
    zone: 'green',
  };
  const decision = evaluateAdmission(snap, undefined, { inFlight, role: 'impl', recent429 });
  snap.zone = decision.zone;
  snap.reason = decision.reason;
  return snap;
}

/** Sliding 60s window of quota hits, keyed by executor. */
export class Recent429Tracker {
  private readonly hits = new Map<string, number[]>();

  record(executor: string, now = Date.now()): void {
    const arr = this.hits.get(executor) ?? [];
    arr.push(now);
    this.hits.set(executor, this.prune(arr, now));
  }

  count(executor: string, now = Date.now()): number {
    const arr = this.prune(this.hits.get(executor) ?? [], now);
    if (arr.length) this.hits.set(executor, arr);
    else this.hits.delete(executor);
    return arr.length;
  }

  totalCount(now = Date.now()): number {
    let n = 0;
    for (const executor of [...this.hits.keys()]) n += this.count(executor, now);
    return n;
  }

  private prune(arr: number[], now: number): number[] {
    return arr.filter((t) => now - t < WINDOW_MS);
  }
}
