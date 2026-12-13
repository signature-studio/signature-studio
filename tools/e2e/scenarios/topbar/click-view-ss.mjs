// topbar/click-view-ss: the top bar's View ss (the Step sequencer, the Channel rack). Its place is measured in this build (guest px 352,61: the second row's icon 337-367): a click hides the Channel rack (TStepSeqForm), the second click shows it again (lib/topbar.mjs viewToggle).
import { defineScenario } from '../../lib/scenario.mjs';
import { viewToggle } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/click-view-ss',
  covers: ['topbar/click/view-ss'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return viewToggle(guest, 'View ss', { x: 352, y: 61 }, ['TStepSeqForm']);
  },
});
