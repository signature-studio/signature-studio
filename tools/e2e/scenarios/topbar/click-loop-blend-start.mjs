// topbar/click-loop-blend-start (Issue #2739): a left click on the top bar's Loop record changes its lit picture (the second click restores it, reported in the notes).
// The place is PLACE.loop (lib/audio.mjs), the one audio/loop-button-toggle measures. Blend record and Start on input are not here: their places are not measured yet (#2727's probe did not place them, and the CI run on this Issue measured no change at the points tried).
import { defineScenario } from '../../lib/scenario.mjs';
import { clickChangesPicture, PLACE } from '../../lib/audio.mjs';

const BUTTONS = [
  { name: 'Loop record', feature: 'topbar/click/loop-record', at: PLACE.loop },
];

export default defineScenario({
  id: 'topbar/click-loop-blend-start',
  covers: ['topbar/click/loop-record'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const results = [];
    for (const b of BUTTONS) {
      const c = await clickChangesPicture(guest, b.at);
      results.push({ part: b.name, feature: b.feature, x: b.at.x, y: b.at.y, changed: c.changed, restored: c.restored });
    }
    const unchanged = results.filter((r) => !r.changed).map((r) => r.part);
    const engineState = (await guest.state())?.state ?? null;
    const notes = results.map((r) => `${r.part} (${r.x},${r.y}): left click changed the lit picture ${r.changed}, restored by the second ${r.restored}`);
    notes.push(unchanged.length === 0 ? 'the light changes on a left click' : `ok false: the lit picture did not change for ${unchanged.join(', ')}`);
    return { ok: unchanged.length === 0, engineState, notes, results };
  },
});
