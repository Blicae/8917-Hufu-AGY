import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateAdmission, probeLocalHost, Recent429Tracker } from '../src/admission.ts';
import type { HostHealthSnapshot } from '../src/types.ts';

const ctx = (over: Partial<{ inFlight: number; role: 'impl' | 'review'; recent429: number }> = {}) => ({
  inFlight: 0, role: 'impl' as const, recent429: 0, ...over,
});

function host(over: Partial<HostHealthSnapshot> = {}): HostHealthSnapshot {
  return {
    host: 'local', sampled_at: '2026-01-01T00:00:00.000Z',
    mem_total_gib: 64, mem_avail_gib: 40, mem_used_pct: 37.5, cpu_cores: 8,
    load1: 0.4, load_ratio: 0.05, disk_avail_gib: 200, disk_used_pct: 40,
    in_flight: 0, recent_429_count_60s: 0, zone: 'green', ...over,
  };
}

test('probeLocalHost reads real memory and disk, and hides the fake Windows load average', () => {
  const snap = probeLocalHost(os.tmpdir(), 'local', 2, 1);
  assert.equal(snap.host, 'local');
  assert.equal(snap.in_flight, 2);
  assert.equal(snap.recent_429_count_60s, 1);
  assert.ok(snap.mem_total_gib > 0);
  assert.ok(snap.mem_avail_gib >= 0);
  assert.ok(snap.mem_avail_gib <= snap.mem_total_gib + 0.2);
  assert.ok(snap.cpu_cores >= 1);
  assert.ok(snap.disk_avail_gib > 0);
  assert.ok(snap.disk_used_pct >= 0 && snap.disk_used_pct <= 100);
  assert.ok(Number.isFinite(snap.mem_used_pct));
  assert.match(snap.sampled_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(snap.zone === 'green' || snap.zone === 'yellow' || snap.zone === 'red');
  assert.equal(typeof snap.reason, 'string');
  if (process.platform === 'win32') {
    assert.equal(snap.load1, null);
    assert.equal(snap.load_ratio, null);
  } else {
    assert.equal(typeof snap.load1, 'number');
    assert.equal(typeof snap.load_ratio, 'number');
    assert.equal(snap.load_ratio, Math.round((snap.load1! / snap.cpu_cores) * 100) / 100);
  }
  const missing = probeLocalHost(path.join(os.tmpdir(), 'hufu-missing-admission', 'nested', 'dir'));
  assert.ok(missing.disk_avail_gib > 0);
  assert.equal(missing.host, 'local');
});

test('evaluateAdmission caps green bursts, drips yellow, and stops on red', () => {
  const healthy = host();
  const open = evaluateAdmission(healthy, undefined, ctx());
  assert.equal(open.zone, 'green');
  assert.equal(open.reason, 'healthy');
  assert.equal(open.allowCount, 4);
  assert.equal(open.headroom, 45);
  assert.equal(open.paceMs, 6000);

  const tight = evaluateAdmission(host({ mem_avail_gib: 18 }), { mem_reserve_gib: 10 }, ctx());
  assert.equal(tight.zone, 'green');
  assert.equal(tight.headroom, 10);
  assert.equal(tight.allowCount, 4);

  const capped = evaluateAdmission(healthy, { max_concurrency: 3, burst_step: 8 }, ctx({ inFlight: 1 }));
  assert.equal(capped.zone, 'green');
  assert.equal(capped.allowCount, 2);
  assert.equal(capped.headroom, 45);

  const review = evaluateAdmission(healthy, { est_mem_per_review_gib: 1.5, pace_interval_ms: 8000 }, ctx({ role: 'review' }));
  assert.equal(review.allowCount, 4);
  assert.equal(review.headroom, 24);
  assert.equal(review.paceMs, 8000);

  const reserved = evaluateAdmission(healthy, { mem_reserve_gib: 30 }, ctx());
  assert.equal(reserved.zone, 'green');
  assert.equal(reserved.headroom, 12);
  assert.equal(reserved.allowCount, 4);

  const caution = evaluateAdmission(healthy, undefined, ctx({ recent429: 1 }));
  assert.deepEqual(
    { zone: caution.zone, allowCount: caution.allowCount, reason: caution.reason },
    { zone: 'yellow', allowCount: 1, reason: 'api_429_caution' },
  );
  const busyCaution = evaluateAdmission(healthy, undefined, ctx({ recent429: 2, inFlight: 3 }));
  assert.equal(busyCaution.zone, 'yellow');
  assert.equal(busyCaution.allowCount, 0);
  assert.equal(busyCaution.reason, 'api_429_caution');

  const warm = evaluateAdmission(host({ mem_avail_gib: 5 }), undefined, ctx());
  assert.equal(warm.zone, 'yellow');
  assert.equal(warm.reason, 'mem_warm');
  assert.equal(warm.allowCount, 1);
  assert.equal(warm.headroom, 1);
  assert.equal(evaluateAdmission(host({ load_ratio: 1.3 }), undefined, ctx()).reason, 'load_warm');
  assert.equal(evaluateAdmission(host({ disk_used_pct: 85, disk_avail_gib: 20 }), undefined, ctx()).reason, 'disk_warm');
  assert.equal(evaluateAdmission(host({ load_ratio: null, load1: null }), undefined, ctx()).reason, 'healthy');

  assert.equal(evaluateAdmission(healthy, { max_concurrency: 2 }, ctx({ inFlight: 2, recent429: 5 })).reason, 'max_concurrency_reached');
  assert.equal(evaluateAdmission(healthy, undefined, ctx({ recent429: 3 })).reason, 'api_429_backoff');
  assert.equal(evaluateAdmission(host({ mem_avail_gib: 3 }), undefined, ctx()).reason, 'mem_low');
  assert.equal(evaluateAdmission(host({ mem_avail_gib: 1, disk_avail_gib: 1 }), undefined, ctx()).reason, 'disk_low');
  assert.equal(evaluateAdmission(host({ mem_avail_gib: 1, load_ratio: 3 }), undefined, ctx()).reason, 'load_high');
  assert.equal(evaluateAdmission(host({ disk_avail_gib: 14 }), undefined, ctx()).reason, 'disk_low');
  assert.equal(evaluateAdmission(host({ disk_used_pct: 90, disk_avail_gib: 20 }), undefined, ctx()).reason, 'disk_low');
  assert.equal(evaluateAdmission(host({ load_ratio: 2 }), undefined, ctx()).reason, 'load_high');
  for (const stop of [
    evaluateAdmission(healthy, { max_concurrency: 1 }, ctx({ inFlight: 1 })),
    evaluateAdmission(healthy, undefined, ctx({ recent429: 3 })),
    evaluateAdmission(host({ mem_avail_gib: 1 }), undefined, ctx()),
    evaluateAdmission(host({ disk_avail_gib: 1 }), undefined, ctx()),
    evaluateAdmission(host({ load_ratio: 3 }), undefined, ctx()),
  ]) {
    assert.equal(stop.zone, 'red');
    assert.equal(stop.allowCount, 0);
    assert.equal(stop.headroom, 0);
  }

  const disabled = evaluateAdmission(healthy, { enabled: false, max_concurrency: 4, burst_step: 3 }, ctx({ inFlight: 1 }));
  assert.equal(disabled.zone, 'green');
  assert.equal(disabled.reason, 'admission_disabled');
  assert.equal(disabled.allowCount, 3);
  assert.equal(disabled.headroom, 3);
  assert.equal(evaluateAdmission(healthy, { enabled: false }, ctx({ recent429: 3 })).reason, 'api_429_backoff');
  assert.equal(evaluateAdmission(healthy, { enabled: false, max_concurrency: 1 }, ctx({ inFlight: 1 })).reason, 'max_concurrency_reached');
  assert.equal(evaluateAdmission(healthy, { enabled: false, max_concurrency: 1 }, ctx({ inFlight: 1, recent429: 3 })).reason, 'api_429_backoff');

  const blind = evaluateAdmission(null, { pace_interval_ms: 500, burst_step: 20 }, ctx());
  assert.equal(blind.reason, 'probe_unavailable');
  assert.equal(blind.zone, 'green');
  assert.equal(blind.allowCount, 16);
  assert.equal(blind.paceMs, 1000);
  assert.equal(evaluateAdmission(null, { pace_interval_ms: 0 }, ctx()).paceMs, 6000);
  assert.equal(evaluateAdmission(null, { pace_interval_ms: 90000 }, ctx()).paceMs, 60000);
  assert.equal(evaluateAdmission(null, { max_concurrency: 2 }, ctx({ inFlight: 2 })).reason, 'max_concurrency_reached');
  assert.equal(evaluateAdmission(null, undefined, ctx({ recent429: 3 })).reason, 'api_429_backoff');
  const paced = evaluateAdmission(null, undefined, ctx({ inFlight: 1 }));
  assert.equal(paced.allowCount, 2);
  assert.equal(paced.reason, 'probe_unavailable');
});

test('calibrated defaults keep a 6.4 GiB desktop green and soften mem_warm', () => {
  const desk32 = evaluateAdmission(host({ mem_total_gib: 32, mem_avail_gib: 6.4, cpu_cores: 8 }), undefined, ctx());
  assert.deepEqual(
    { zone: desk32.zone, reason: desk32.reason, headroom: desk32.headroom, allowCount: desk32.allowCount },
    { zone: 'green', reason: 'healthy', headroom: 4, allowCount: 4 },
  );
  const desk32Wide = evaluateAdmission(host({ mem_total_gib: 32, mem_avail_gib: 6.4, cpu_cores: 16 }), undefined, ctx());
  assert.equal(desk32Wide.headroom, 4);
  assert.equal(desk32Wide.allowCount, 4);

  const desk64 = evaluateAdmission(host({ mem_total_gib: 64, mem_avail_gib: 6.4, cpu_cores: 8 }), undefined, ctx());
  assert.deepEqual(
    { zone: desk64.zone, reason: desk64.reason, headroom: desk64.headroom, allowCount: desk64.allowCount },
    { zone: 'green', reason: 'healthy', headroom: 3, allowCount: 3 },
  );
  const desk64Wide = evaluateAdmission(host({ mem_total_gib: 64, mem_avail_gib: 6.4, cpu_cores: 16 }), undefined, ctx());
  assert.equal(desk64Wide.allowCount, 3);

  const mid = evaluateAdmission(host({ mem_total_gib: 24, mem_avail_gib: 6.4, cpu_cores: 8 }), undefined, ctx());
  assert.equal(mid.zone, 'green');
  assert.equal(mid.headroom, 5);
  assert.equal(mid.allowCount, 4);

  const reviewDefault = evaluateAdmission(host(), undefined, ctx({ role: 'review' }));
  assert.equal(reviewDefault.zone, 'green');
  assert.equal(reviewDefault.headroom, 72);
  assert.equal(reviewDefault.allowCount, 4);

  const aboveSmallReserve = evaluateAdmission(host({ mem_total_gib: 32, mem_avail_gib: 3.5 }), undefined, ctx());
  assert.equal(aboveSmallReserve.zone, 'yellow');
  assert.equal(aboveSmallReserve.reason, 'mem_warm');
  assert.equal(aboveSmallReserve.headroom, 0);
  assert.equal(aboveSmallReserve.allowCount, 1);
  assert.equal(evaluateAdmission(host({ mem_total_gib: 64, mem_avail_gib: 3.5 }), undefined, ctx()).reason, 'mem_low');

  const floored = evaluateAdmission(host({ mem_total_gib: 8, mem_avail_gib: 2.5, cpu_cores: 4 }), undefined, ctx());
  assert.equal(floored.reason, 'mem_warm');
  assert.equal(floored.headroom, 0);
  assert.equal(floored.allowCount, 1);

  const warmIdle = evaluateAdmission(host({ mem_avail_gib: 5.5, cpu_cores: 16 }), { burst_step: 8, max_concurrency: 8 }, ctx());
  assert.equal(warmIdle.zone, 'yellow');
  assert.equal(warmIdle.reason, 'mem_warm');
  assert.equal(warmIdle.headroom, 1);
  assert.equal(warmIdle.allowCount, 1);
  const warmHeld = evaluateAdmission(host({ mem_avail_gib: 5.5 }), { burst_step: 8 }, ctx({ inFlight: 1 }));
  assert.equal(warmHeld.reason, 'mem_warm');
  assert.equal(warmHeld.allowCount, 0);
  const warmFull = evaluateAdmission(host({ mem_avail_gib: 5.5 }), { burst_step: 8, max_concurrency: 8 }, ctx({ inFlight: 2 }));
  assert.equal(warmFull.reason, 'mem_warm');
  assert.equal(warmFull.allowCount, 0);
  const warmEmpty = evaluateAdmission(host({ mem_avail_gib: 4.4 }), undefined, ctx());
  assert.equal(warmEmpty.reason, 'mem_warm');
  assert.equal(warmEmpty.headroom, 0);
  assert.equal(warmEmpty.allowCount, 1);
  assert.equal(evaluateAdmission(host({ mem_avail_gib: 4.4 }), undefined, ctx({ inFlight: 1 })).allowCount, 0);
  const justGreen = evaluateAdmission(host({ mem_avail_gib: 5.7, cpu_cores: 16 }), { burst_step: 8 }, ctx());
  assert.equal(justGreen.zone, 'green');
  assert.equal(justGreen.reason, 'healthy');
  assert.equal(justGreen.headroom, 2);
  assert.equal(justGreen.allowCount, 2);

  const reviewWarm = evaluateAdmission(host({ mem_avail_gib: 4.6 }), undefined, ctx({ role: 'review' }));
  assert.equal(reviewWarm.reason, 'mem_warm');
  assert.equal(reviewWarm.headroom, 1);
  assert.equal(reviewWarm.allowCount, 1);
  assert.equal(evaluateAdmission(host({ mem_avail_gib: 4.6 }), undefined, ctx()).headroom, 0);

  const estZone = evaluateAdmission(host({ mem_avail_gib: 10 }), { est_mem_per_ticket_gib: 3.5 }, ctx());
  assert.equal(estZone.zone, 'yellow');
  assert.equal(estZone.reason, 'mem_warm');
  assert.equal(estZone.headroom, 1);
  assert.equal(estZone.allowCount, 1);
  const estGreen = evaluateAdmission(host({ mem_avail_gib: 12 }), { est_mem_per_ticket_gib: 3.5 }, ctx());
  assert.equal(estGreen.zone, 'green');
  assert.equal(estGreen.headroom, 2);
  assert.equal(estGreen.allowCount, 2);
  const reserveCut = evaluateAdmission(host({ mem_avail_gib: 40 }), { mem_reserve_gib: 37 }, ctx());
  assert.equal(reserveCut.zone, 'green');
  assert.equal(reserveCut.headroom, 3);
  assert.equal(reserveCut.allowCount, 3);
  const reserveLow = evaluateAdmission(host({ mem_avail_gib: 12 }), { mem_reserve_gib: 30 }, ctx());
  assert.equal(reserveLow.zone, 'red');
  assert.equal(reserveLow.reason, 'mem_low');
  assert.equal(reserveLow.allowCount, 0);

  const caution = evaluateAdmission(host({ mem_avail_gib: 5 }), undefined, ctx({ recent429: 1 }));
  assert.deepEqual(
    { zone: caution.zone, allowCount: caution.allowCount, headroom: caution.headroom, reason: caution.reason },
    { zone: 'yellow', allowCount: 1, headroom: 0, reason: 'api_429_caution' },
  );
  const cautionBusy = evaluateAdmission(host({ mem_avail_gib: 5 }), undefined, ctx({ recent429: 1, inFlight: 1 }));
  assert.equal(cautionBusy.allowCount, 0);
  assert.equal(cautionBusy.reason, 'api_429_caution');
  const loadIdle = evaluateAdmission(host({ load_ratio: 1.3 }), undefined, ctx());
  assert.equal(loadIdle.reason, 'load_warm');
  assert.equal(loadIdle.allowCount, 1);
  assert.equal(loadIdle.headroom, 0);
  assert.equal(evaluateAdmission(host({ load_ratio: 1.3 }), undefined, ctx({ inFlight: 2 })).allowCount, 0);
  const diskIdle = evaluateAdmission(host({ disk_used_pct: 85, disk_avail_gib: 20 }), undefined, ctx());
  assert.equal(diskIdle.reason, 'disk_warm');
  assert.equal(diskIdle.allowCount, 1);
  assert.equal(diskIdle.headroom, 0);
  assert.equal(evaluateAdmission(host({ disk_used_pct: 85, disk_avail_gib: 20 }), undefined, ctx({ inFlight: 1 })).allowCount, 0);
  assert.equal(
    evaluateAdmission(host({ mem_avail_gib: 5 }), { max_concurrency: 2 }, ctx({ inFlight: 2 })).reason,
    'max_concurrency_reached',
  );
});

test('Recent429Tracker expires hits outside the 60s window', () => {
  const tracker = new Recent429Tracker();
  const t0 = 1_700_000_000_000;
  tracker.record('codex', t0);
  tracker.record('codex', t0 + 1000);
  tracker.record('claude', t0 + 2000);
  assert.equal(tracker.count('codex', t0 + 30_000), 2);
  assert.equal(tracker.count('claude', t0 + 30_000), 1);
  assert.equal(tracker.totalCount(t0 + 30_000), 3);
  assert.equal(tracker.count('codex', t0 + 60_000), 1);
  assert.equal(tracker.count('codex', t0 + 61_000), 0);
  assert.equal(tracker.totalCount(t0 + 62_000), 0);
  assert.equal(tracker.count('nobody', t0), 0);
});

test('split host caps admit review when 11 implementations are active, including warm zones', () => {
  const healthy = {
    host: 'local', sampled_at: new Date().toISOString(), zone: 'green' as const,
    cpu_cores: 16, load1: 1, load_ratio: 0.1,
    mem_total_gib: 32, mem_avail_gib: 24, mem_used_pct: 25,
    disk_avail_gib: 100, disk_used_pct: 20, in_flight: 11, recent_429_count_60s: 0,
  };
  const cfg = { max_concurrency: 11, max_review_concurrency: 4 };
  const reviewing = { inFlight: 11, roleInFlight: 0, role: 'review' as const, recent429: 0 };
  assert.equal(evaluateAdmission(healthy, cfg, reviewing).allowCount, 4);
  for (const [probe, reason] of [
    [{ ...healthy, load_ratio: 1.5 }, 'load_warm'],
    [{ ...healthy, mem_avail_gib: 3.4 }, 'mem_warm'],
    [{ ...healthy, disk_used_pct: 86 }, 'disk_warm'],
  ] as const) {
    const decision = evaluateAdmission(probe, cfg, reviewing);
    assert.equal(decision.reason, reason);
    assert.equal(decision.allowCount, 1);
    assert.equal(evaluateAdmission(probe, cfg, { ...reviewing, roleInFlight: 1 }).allowCount, 0);
  }
  assert.equal(evaluateAdmission(healthy, cfg, { ...reviewing, recent429: 1 }).allowCount, 0);
  assert.equal(evaluateAdmission({ ...healthy, load_ratio: 2 }, cfg, reviewing).allowCount, 0);
  assert.equal(evaluateAdmission(healthy, { max_concurrency: 11 }, reviewing).allowCount, 0);
  assert.equal(evaluateAdmission(null, { ...cfg, burst_step: 4 }, { ...reviewing, role: 'impl', roleInFlight: 7 }).allowCount, 4);
});
