// topbar/click-tquickedittoolbarpanel-7: a left click: the picture of the part changes, or a window opens, on the top bar's part tquickedittoolbarpanel-7 (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { partOperation } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/click-tquickedittoolbarpanel-7',
  covers: ['topbar/click/tquickedittoolbarpanel-7', 'topbar/part/tquickedittoolbarpanel-7'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  expectFail: 'new', // the part is a self-animating CPU meter: its click's picture change is not attributed (moves by itself, fails closed) and no window opens (Issue #2995 runs at DPR 2); PM triage
  async run({ guest }) {
    return partOperation(guest, 'tquickedittoolbarpanel-7', 'click');
  },
});
