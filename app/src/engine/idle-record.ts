// One engine idle as the page keeps it (`app.idles`: window.__app and the engine-run beacon read it). Pure: the Worker's idle report and the instant the page took it.
import type { CpuLoadHistory } from './guest-cpu-load.ts';
import type { FrameRateView } from './guest-frame-rate.ts';
import type { FromWorker } from './protocol.ts';

export interface IdleRecord {
  at: number;
  busyMs: number | null;
  busyTotalMs: number;
  n: number;
  now: number;
  next: number;
  dwm: number | null;
  /** what the guest shows in its View FPS and CPU Load fields at this idle; absent when the report has no guest memory */
  view?: { frameRate: FrameRateView; cpuLoad: CpuLoadHistory };
}

export function idleRecord(m: Extract<FromWorker, { t: 'idle' }>, at: number): IdleRecord {
  return {
    at,
    busyMs: m.busyMs,
    busyTotalMs: m.stats.busyTotalMs,
    n: m.n,
    now: m.now,
    next: m.next,
    dwm: m.dwm ?? null,
    ...(m.view ? { view: m.view } : {}),
  };
}
