// Issue #3100: the stop note the engine's Worker writes when the engine stops after a reload (worker.ts): the lazy file that an engine thread read last (on any thread, the OS threads too: lazy-file.ts)
// and how long that read waited, and how many HKCU records the start-up restore replayed. A value the page cannot know is written as 不明. Pure: facts in, text out.

export interface StopNoteFacts {
  /** the path of the lazy file that the last read (of any engine thread) read, or null when no read was recorded */
  lazyPath: string | null;
  /** how long that read waited for its bytes (ms), or null */
  lazyWaitMs: number | null;
  /** the HKCU records the start-up restore replayed, or null when the restore did not hand them over */
  restoredRecords: number | null;
}

const UNKNOWN = '不明';

export function reloadStopNote(f: StopNoteFacts): string {
  const path = f.lazyPath ?? UNKNOWN;
  const wait = f.lazyWaitMs === null ? UNKNOWN : `${Math.round(f.lazyWaitMs)} ms`;
  const records = f.restoredRecords === null ? UNKNOWN : `${f.restoredRecords} records`;
  return `stop note: last lazy read ${path}, waited ${wait}; HKCU restore replayed ${records}`;
}
