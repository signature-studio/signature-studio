// topbar/wheel-tquickedittoolbar: wheel notches: the picture of the part changes, on the top bar's part tquickedittoolbar (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { wheelByAreas } from './_wheel-areas.mjs';

export default defineScenario({
  id: 'topbar/wheel-tquickedittoolbar',
  covers: ['topbar/wheel/tquickedittoolbar', 'topbar/part/tquickedittoolbar'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  expectFail: 'new', // #3106: no wheel effect in still areas at DPR 2 (no change that holds and returns under the opposite notches). See pm-work/findings/topbar-wheel-tquickedittoolbar-dpr2.md.
  async run({ guest }) {
    return wheelByAreas(guest, 'tquickedittoolbar');
  },
});
