// input/mouse-wheel-horizontal-piano-roll: a horizontal wheel (deltaX) over the Piano roll should reach the engine and move its view. The page sends no horizontal wheel (keymap.ts and pointer.ts read deltaY only): a known gap, recorded.
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';
import * as I from '../../lib/input.mjs';

async function wheelHorizontal({ guest, page }) {
  const pr = await I.pianoRollCentre(guest);
  if (!pr) return { ok: false, engineState: await I.stateOf(guest), notes: ['no Piano roll window (F7)'] };
  const before = await I.snap(guest, pr.rect);
  const mark = await I.markSeq(page);
  await I.wheelAt(guest, pr.x, pr.y, 2, -120, 0);
  await I.settle(page, 8000);
  await sleep(1000);
  const after = await I.snap(guest, pr.rect);
  const recs = await I.recordsSince(page, mark);
  const wheels = recs.filter((r) => r.desc.startsWith('wheel ')).length;
  return {
    ok: wheels >= 2 && before.hash !== after.hash,
    engineState: await I.stateOf(guest),
    notes: [`horizontal wheel (deltaX -120) x2 over the Piano roll: wheel records ${wheels}; the picture ${before.hash === after.hash ? 'unchanged' : 'changed'}`],
  };
}

export default defineScenario({
  id: 'input/mouse-wheel-horizontal-piano-roll',
  covers: ['input/mouse/wheel-horizontal'],
  expectFail: 'new',
  run: wheelHorizontal,
});
