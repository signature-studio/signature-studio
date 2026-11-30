import { describe, expect, it } from 'vitest';
import { cancelDeadlineWait, deadlineWait, type DeadlineWait } from '../../src/engine/deadline-wait.ts';

// the 1st wait and the 17th share a slot (16 slots, taken in order): 15 waits made between them, none cancelled before the 17th fires
async function firedAfter(cancelFirst: boolean): Promise<number> {
  const first = deadlineWait(() => {}, 10000);
  const others: DeadlineWait[] = [];
  for (let i = 0; i < 15; i++) others.push(deadlineWait(() => {}, 10000));
  let firedAt = -1;
  const t0 = performance.now();
  const live = deadlineWait(() => {
    firedAt = performance.now() - t0;
  }, 50);
  expect(live.slot).toBe(first.slot);
  if (cancelFirst) cancelDeadlineWait(first);
  await new Promise((r) => setTimeout(r, 1000));
  for (const h of [first, ...others, live]) cancelDeadlineWait(h);
  return firedAt;
}

describe('deadlineWait', () => {
  it('control: a live wait of a shared slot fires at its deadline when nothing of the slot is cancelled', async () => {
    const firedAt = await firedAfter(false);
    expect(firedAt).toBeGreaterThanOrEqual(0);
    expect(firedAt).toBeLessThan(500);
  });

  it('a cancelled wait does not stop a live wait of the same slot', async () => {
    const firedAt = await firedAfter(true);
    expect(firedAt).toBeGreaterThanOrEqual(0);
    expect(firedAt).toBeLessThan(500);
  });
});
