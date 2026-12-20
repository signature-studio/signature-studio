import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';
import { pixelHashRegion } from '../../lib/common.mjs';
import { rest, space } from '../../lib/audio.mjs';
import { valueMenuChoice, valuePanel } from './_value-menu.mjs';

const PART = 'tquickedittoolbarpanel-9';
const MENU_AT = { fx: 0.5, fy: 0.5 };
// On the 136×41 reference panel the unit is in the upper-right corner,
// above the position digits. Scale both crops from the live panel rectangle.
const unitRegion = ({ x, y, w, h }) => ({ x: x + w * 112 / 136, y: y + h * 4 / 41, w: w * 23 / 136, h: h * 11 / 41 });
const digitsRegion = ({ x, y, w, h }) => ({ x: x + w * 12 / 136, y: y + h * 8 / 41, w: w * 99 / 136, h: h * 27 / 41 });

export default defineScenario({
  id: 'topbar/value-position',
  covers: ['topbar/value/position'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    const { hit, rect } = await valuePanel(guest, PART);
    const engineState = (await guest.state())?.state ?? null;
    if (!rect) return { ok: false, engineState, notes: ['Song Position: no visible panel #9 rectangle in the window table'], results: [] };

    await rest(guest);
    // Verify the on-screen unit by changing it to M:S:CS and explicitly selecting B:S:T again.
    // A guest-memory match alone could come from an unused resource string.
    const chooseMode = (label, fy) => valueMenuChoice(guest, PART, {
      at: MENU_AT, item: { fx: 0.469, fy }, label, region: unitRegion,
    });
    const minutes = await chooseMode('Minute : Second : Centisecond', 0.128);
    const bars = await chooseMode('Bar : Beat/Step : Tick', 0.072);
    const m = minutes.results[0];
    const b = bars.results[0];
    const unitShown = !!(minutes.ok && bars.ok && m.before === m.control && b.before === b.control
      && m.after === b.control && b.after === m.control);

    const digits = digitsRegion(rect);
    const sample = () => pixelHashRegion(guest, digits);
    const before = await sample();
    await sleep(600);
    const control = await sample();
    const initiallyStopped = before === control;
    let moved = false;
    let stopped = false;
    if (initiallyStopped) {
      try {
        await space(guest);
        await sleep(1500);
        const running = await sample();
        await sleep(600);
        moved = running !== control && (await sample()) !== running;
      } finally {
        await space(guest);
      }
      const stop = await sample();
      await sleep(600);
      stopped = (await sample()) === stop;
    }

    const operation = 'Space (transport start/stop)';
    const notes = [...minutes.notes, ...bars.notes,
      `Song Position: window table panel #9 lid ${hit.lid} at ${rect.x},${rect.y} ${rect.w}x${rect.h}; B:S:T unit pixels restored ${unitShown}; ${operation}: initially stopped ${initiallyStopped}, digits moved ${moved}, stopped ${stopped}`];
    const row = { feature: 'topbar/value/position', unit: unitShown ? 'B:S:T' : null, initiallyStopped, moved, stopped, part: hit.lid, rect, operation };
    return { ok: unitShown && initiallyStopped && moved && stopped, engineState: (await guest.state())?.state ?? engineState, notes, results: [row] };
  },
});
