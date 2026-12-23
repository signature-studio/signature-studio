// topbar/drag-twpcontrol: a drag along its longer side: the picture of the part changes, on the top bar's part twpcontrol (its place from the window table).
import { defineScenario } from '../../lib/scenario.mjs';
import { tracedPartOperation } from './_part-trace.mjs';

export default defineScenario({
  id: 'topbar/drag-twpcontrol',
  covers: ['topbar/drag/twpcontrol', 'topbar/part/twpcontrol'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return tracedPartOperation(guest, 'twpcontrol', 'drag');
  },
});
