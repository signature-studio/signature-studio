// topbar/drag-splitter-1: a drag along its longer side: the picture of the part changes, on the top bar's part splitter-1 (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { partOperation } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/drag-splitter-1',
  covers: ['topbar/drag/splitter-1', 'topbar/part/splitter-1'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  expectFail: '#2365', // #2365: no movement at 4k-dpr2 and at 4k-dpr1 alike (not specific to DPR 2). At 4k-dpr2 the press is taken by the splitter's own window (lid 82, the top-most one there), and a left drag moves TWPControl's part at both DPRs (drag-twpcontrol); the splitter's own response is not confirmed. The engine log records the right button only (note_rbutton), so whether the left press reaches the splitter is not confirmed either
  async run({ guest }) {
    return partOperation(guest, 'splitter-1', 'drag');
  },
});
