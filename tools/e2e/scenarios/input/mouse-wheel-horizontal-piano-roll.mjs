// A horizontal wheel (deltaX) over the Piano roll reaches the engine and moves its view.
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';
import { sleep } from '../../lib/flow.mjs';

export default defineScenario({
  id: 'input/mouse-wheel-horizontal-piano-roll',
  covers: ['input/mouse/wheel-horizontal'],
  async run({ guest, page }) {
    const pr = await I.pianoRollCentre(guest);
    if (!pr) return { ok: false, engineState: await I.stateOf(guest), notes: ['no Piano roll window (F7)'] };
    // Chromium divides CDP wheel deltas by DPR. Deliver 120 DOM pixels for each notch at every display scale.
    const notch = 120 * await page.evaluate(() => window.devicePixelRatio);
    const wheel = (sign) => I.wheelAt(guest, pr.x, pr.y, 2, sign * notch, 0);
    await wheel(-1); // leave room to scroll right even if an earlier scenario reached the right edge
    await I.settle(page, 8000);
    await sleep(1000);
    let before = await I.snap(guest, pr.rect);
    const notes = [];
    let ok = true;
    for (const sign of [1, -1]) {
      const mark = await I.markSeq(page);
      await wheel(sign);
      await I.settle(page, 8000);
      await sleep(1000);
      const after = await I.snap(guest, pr.rect);
      const records = (await I.recordsSince(page, mark)).filter((r) => r.desc.startsWith(`wheel horizontal ${sign * 120} at screen (`));
      const processed = records.filter((r) => r.processed && !r.dropped).length;
      const changed = before.hash !== after.hash;
      ok &&= processed >= 2 && changed;
      notes.push(`horizontal wheel ${sign > 0 ? 'right' : 'left'}: ${processed}/${records.length} records processed; Piano roll picture ${changed ? 'changed' : 'unchanged'}`);
      before = after;
    }
    return { ok, engineState: await I.stateOf(guest), notes };
  },
});
