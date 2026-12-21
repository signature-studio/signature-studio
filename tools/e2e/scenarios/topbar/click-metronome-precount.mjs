// topbar/click-metronome-precount (Issue #2738): a left click on the top bar's Metronome and Precount lights changes their picture. The places are PLACE.metronome and PLACE.countIn (lib/audio.mjs, the guest's pixels, measured by topbar/probe-toolbar-row).
// The verdict is the change of the button's picture on the first click (clickChangesPicture, as audio/metronome-button-toggle and audio/count-in-button-toggle); the second click is reported as restored.
import { defineScenario } from '../../lib/scenario.mjs';
import { clickChangesPicture, PLACE } from '../../lib/audio.mjs';

const BUTTONS = [
  { name: 'Metronome', feature: 'topbar/click/metronome', at: PLACE.metronome },
  { name: 'Precount', feature: 'topbar/click/precount', at: PLACE.countIn },
];

export default defineScenario({
  id: 'topbar/click-metronome-precount',
  covers: ['topbar/click/metronome', 'topbar/click/precount'],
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
    notes.push(unchanged.length === 0 ? 'both lights change on a left click' : `ok false: the lit picture did not change for ${unchanged.join(', ')}`);
    return { ok: unchanged.length === 0, engineState, notes, results };
  },
});
