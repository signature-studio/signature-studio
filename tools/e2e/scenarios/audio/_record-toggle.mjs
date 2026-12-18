import { boxAt, clickAt, PLACE, playStop, rest } from '../../lib/audio.mjs';
import { picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { clipRect, regionHash } from '../../lib/picture.mjs';

function maxRgbDelta(a, b, rect) {
  const bounds = clipRect(a, rect);
  if (!bounds || a.w !== b.w || a.h !== b.h) throw new Error('incomparable record button frames');
  const [x0, y0, x1, y1] = bounds;
  let delta = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      for (let c = 0; c < 3; c++) {
        delta = Math.max(delta, Math.abs(a.bytes[y * a.stride + 4 * x + c] - b.bytes[y * b.stride + 4 * x + c]));
      }
    }
  }
  return delta;
}

export async function checkRecordToggle({ guest }, radius = 14) {
  const rect = boxAt(PLACE.record, radius);
  const clickAndRead = async () => {
    await clickAt(guest, PLACE.record);
    await rest(guest);
    await sleep(500);
    return picture(guest);
  };
  await rest(guest);
  const before = await picture(guest);
  const toggled = await clickAndRead();
  const after = await clickAndRead();
  const changed = regionHash(before, rect) !== regionHash(toggled, rect);
  const toggleDelta = maxRgbDelta(before, toggled, rect);
  const restoreDelta = maxRgbDelta(before, after, rect);
  // The first paint and the repaint of the same icon can differ by one 8-bit RGB level.
  // A one-level shift must neither count as a toggle nor prevent detecting the restored icon.
  const restored = restoreDelta <= 1;
  await playStop(guest).catch(() => false);
  return {
    ok: changed && toggleDelta > 1 && restored,
    engineState: (await guest.state())?.state ?? null,
    results: { changed, restored, toggleDelta, restoreDelta },
    notes: [`record button picture changed on the click ${changed}, restored by the second ${restored} (max RGB deltas: ${toggleDelta}, ${restoreDelta})`],
  };
}
