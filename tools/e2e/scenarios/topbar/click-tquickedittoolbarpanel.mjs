// topbar/click-tquickedittoolbarpanel: a left click: the picture of the part changes, or a window opens, on the top bar's part tquickedittoolbarpanel (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { partOperation } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/click-tquickedittoolbarpanel',
  covers: ['topbar/click/tquickedittoolbarpanel', 'topbar/part/tquickedittoolbarpanel'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  expectFail: 'new', // no effect at DPR 1 and at DPR 2 (run of 2026-12-18: the picture does not change, no window opens). Not a DPR 2 defect; the part is not identified (features/topbar.tsv), so its function is not known
  async run({ guest }) {
    return partOperation(guest, 'tquickedittoolbarpanel', 'click');
  },
});
