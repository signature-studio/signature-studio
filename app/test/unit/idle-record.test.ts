import { describe, expect, it } from 'vitest';
import { newDriverStats } from '../../src/engine/idle-driver.ts';
import { idleRecord } from '../../src/engine/idle-record.ts';
import type { FromWorker } from '../../src/engine/protocol.ts';

type IdleReport = Extract<FromWorker, { t: 'idle' }>;

const frameRate = { count: 37, mode: 1, label: 0x30000, caption: '60' };
const cpuLoad = { count: 4, next: 2, sample: 30, caption: '30%' };

function report(over: Partial<IdleReport> = {}): IdleReport {
  return {
    t: 'idle',
    n: 1200,
    now: 123_000,
    next: 124_000,
    busyMs: 2.5,
    abs: 5000,
    stats: { ...newDriverStats(), busyTotalMs: 800, idleCount: 1200 },
    queued: 0,
    caps: { input: true, appview: true, display: false },
    dwm: 77,
    ...over,
  };
}

describe('idleRecord: the page keeps one record per engine idle', () => {
  it('a report with the guest view keeps it', () => {
    const r = idleRecord(report({ view: { frameRate, cpuLoad } }), 5000);
    expect(r.view).toEqual({ frameRate, cpuLoad });
    expect(r).toMatchObject({ at: 5000, n: 1200, now: 123_000, next: 124_000 });
  });

  it('a report without guest memory has no view key', () => {
    const r = idleRecord(report(), 5000);
    expect('view' in r).toBe(false);
    expect(Object.keys(r)).not.toContain('view');
  });

  it('the seven fields keep their values, with null for a first idle and a missing dwm count', () => {
    expect(idleRecord(report(), 5000)).toEqual({
      at: 5000,
      busyMs: 2.5,
      busyTotalMs: 800,
      n: 1200,
      now: 123_000,
      next: 124_000,
      dwm: 77,
    });
    expect(idleRecord(report({ busyMs: null, dwm: undefined }), 5000)).toEqual({
      at: 5000,
      busyMs: null,
      busyTotalMs: 800,
      n: 1200,
      now: 123_000,
      next: 124_000,
      dwm: null,
    });
  });
});
