// input/mouse-wheel-horizontal-piano-roll: a horizontal wheel to the right over the Piano roll (deltaX 100 per event) reaches the engine as horizontal wheels (WM_MOUSEHWHEEL) and its picture changes.
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';
import * as I from '../../lib/input.mjs';

function countHorizontal(records, delta, rect) {
  return records.filter(({ desc, processed }) => {
    if (!processed) return false;
    const m = /^wheel horizontal (-?120) at screen \((-?\d+), (-?\d+)\)$/.exec(desc);
    if (!m || Number(m[1]) !== delta) return false;
    // CDP-to-guest coordinate rounding can put the pointer one pixel off centre at DPR 2.
    const x = Number(m[2]);
    const y = Number(m[3]);
    return x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
  }).length;
}

async function scrollPianoRoll({ guest, page }) {
  const pr = await I.pianoRollCentre(guest);
  if (!pr) return { ok: false, engineState: await I.stateOf(guest), notes: ['no Piano roll window (F7)'] };
  // the window is kept between scenarios, so its view may be at the right end: the wheel first goes left (15 events), leaving room to move right
  const leftMark = await I.markSeq(page);
  await I.wheelAt(guest, pr.x, pr.y, 15, -100, 0);
  await I.settle(page, 8000);
  await sleep(800);
  const left = countHorizontal(await I.recordsSince(page, leftMark), -120, pr.rect);
  const before = await I.snap(guest, pr.rect);
  const rightMark = await I.markSeq(page);
  // the same fixed 100 px per event at every DPR (not scaled by DPR): at DPR 1 one event is one notch (WheelAccumulator); at DPR 2 the DOM delta is halved (CDP / DPR), so about two events make a notch. Ten events leave a margin over the bar of 3 processed records
  await I.wheelAt(guest, pr.x, pr.y, 10, 100, 0);
  await I.settle(page, 8000);
  await sleep(1000);
  const after = await I.snap(guest, pr.rect);
  const right = countHorizontal(await I.recordsSince(page, rightMark), 120, pr.rect);
  const changed = before.hash !== after.hash;
  return { ok: left >= 3 && right >= 3 && changed, engineState: await I.stateOf(guest), notes: [`wheel deltaX -100 x15 then +100 x10 at ${pr.x},${pr.y}: Piano roll processed ${left} left (-120) and ${right} right (+120) horizontal records; picture ${changed ? 'changed' : 'unchanged'}`] };
}

export default defineScenario({
  id: 'input/mouse-wheel-horizontal-piano-roll',
  covers: ['input/mouse/wheel-horizontal'],
  displays: ['4k-dpr1', '4k-dpr2'],
  run: scrollPianoRoll,
});
