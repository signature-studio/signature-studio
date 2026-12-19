// topbar/click-tquickedittoolbar: a left click: the picture of the part changes, or a window opens, on the top bar's part tquickedittoolbar (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { partOperation } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/click-tquickedittoolbar',
  covers: ['topbar/click/tquickedittoolbar', 'topbar/part/tquickedittoolbar'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return partOperation(guest, 'tquickedittoolbar', 'click');
  },
});
