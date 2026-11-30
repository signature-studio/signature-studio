// the driver's wait for a deadline is Atomics.waitAsync with a timeout on a word that only a cancel notifies (Issue #1397): a setTimeout whose nesting is deeper than five waits at least 4 ms, and the deadlines of
// the idle chain are nested that way. A cancelled wait resolves at once (the notify) and does nothing when it does.
export interface DeadlineWait {
  live: boolean;
  slot: number;
}
type WaitAsyncResult =
  | { async: false; value: 'not-equal' | 'timed-out' }
  | { async: true; value: Promise<'ok' | 'timed-out'> };
const DEADLINE_SLOTS = 16;
const deadlineWords = new Int32Array(new SharedArrayBuffer(DEADLINE_SLOTS * 4));
let nextDeadlineSlot = 0;
export function deadlineWait(fn: () => void, ms: number): DeadlineWait {
  const slot = nextDeadlineSlot++ & (DEADLINE_SLOTS - 1);
  const h: DeadlineWait = { live: true, slot };
  const fire = (): void => {
    if (h.live) {
      h.live = false;
      fn();
    }
  };
  const due = performance.now() + Math.max(0, ms);
  const arm = (left: number): void => {
    const expected = Atomics.load(deadlineWords, slot);
    const w = (
      Atomics as unknown as { waitAsync(ia: Int32Array, i: number, v: number, t: number): WaitAsyncResult }
    ).waitAsync(deadlineWords, slot, expected, Math.max(0, left));
    if (w.async)
      void w.value.then((v) => {
        const now = performance.now();
        if (v === 'timed-out' || now >= due) fire();
        else if (h.live) arm(due - now);
      });
    else if (w.value === 'timed-out') void Promise.resolve().then(fire);
  };
  arm(ms);
  return h;
}
export function cancelDeadlineWait(h: DeadlineWait): void {
  if (!h.live) return;
  h.live = false;
  Atomics.add(deadlineWords, h.slot, 1);
  Atomics.notify(deadlineWords, h.slot);
}
