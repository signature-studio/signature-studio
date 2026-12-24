// topbar/wheel-twpcontrol-grid: wheel notches on the top bar's part twpcontrol (TWPControl #1) at the scrollable Playlist grid inside it (lib/topbar.mjs partTargetPoint),
// so the wheel lands on the grid at every display's DPR, 4k-random (DPR 1.01 to 3.00) included. The part's picture must change with no other input.
// The centre is not used here: at DPR 2.35 and 2.72 it is the empty Pattern Picker (topbar/wheel-twpcontrol checks the centre at the fixed DPRs only).
import { defineScenario } from '../../lib/scenario.mjs';
import { partOperation } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/wheel-twpcontrol-grid',
  covers: ['topbar/wheel/twpcontrol', 'topbar/part/twpcontrol'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return partOperation(guest, 'twpcontrol', 'wheel');
  },
});
