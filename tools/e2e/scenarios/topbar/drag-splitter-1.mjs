// topbar/drag-splitter-1: a drag along its longer side: the picture of the part changes, on the top bar's part splitter-1 (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { partOperation } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/drag-splitter-1',
  covers: ['topbar/drag/splitter-1', 'topbar/part/splitter-1'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  expectFail: '#2365', // #2365: no effect at DPR 1 and DPR 2 (runs of 2026-12-19): the part's rectangle does not move for a drag along either axis, while drag-twpcontrol and drag-twpcontrol-3 change their parts at DPR 2. The engine log keeps only right-button lines (lift/runtime/ss_input.c note_rbutton), so a left-button drag is not in it. A diagnostic run at DPR 2 (2026-12-19) dragged from the left edge and from the centre: the rectangle and the picture did not change. The cause is not confirmed
  async run({ guest }) {
    return partOperation(guest, 'splitter-1', 'drag');
  },
});
