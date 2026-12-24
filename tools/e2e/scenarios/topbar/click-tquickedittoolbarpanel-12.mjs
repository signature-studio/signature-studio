// topbar/click-tquickedittoolbarpanel-12: a left click: the picture of the part changes, or a window opens, on the top bar's part tquickedittoolbarpanel-12 (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { partOperation } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/click-tquickedittoolbarpanel-12',
  covers: ['topbar/click/tquickedittoolbarpanel-12', 'topbar/part/tquickedittoolbarpanel-12'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  expectFail: 'new', // no effect at DPR 2 (Issue #2995 run: the picture is unchanged, the rect has 10 colours, no window opens; the delivery of the click is not traced in this run); PM triage
  async run({ guest }) {
    return partOperation(guest, 'tquickedittoolbarpanel-12', 'click');
  },
});
