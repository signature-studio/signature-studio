// windows/browser-tab-7: pressing strip slot 7 changes the selected tab.
import { defineScenario } from '../../lib/scenario.mjs';
import { browserTabSlot } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/browser-tab-7',
  covers: ['windows/browser/tab-7'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return browserTabSlot(guest, 7);
  },
});
