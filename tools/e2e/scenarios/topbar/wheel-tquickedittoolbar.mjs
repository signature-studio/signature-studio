// topbar/wheel-tquickedittoolbar: wheel notches: the picture of the part changes, on the top bar's part tquickedittoolbar (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { partOperation } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/wheel-tquickedittoolbar',
  covers: ['topbar/wheel/tquickedittoolbar', 'topbar/part/tquickedittoolbar'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return partOperation(guest, 'tquickedittoolbar', 'wheel');
  },
});
