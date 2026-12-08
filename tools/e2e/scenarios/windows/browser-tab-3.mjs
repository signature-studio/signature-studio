// windows/browser-tab-3: pressing strip slot 3 changes the selected tab.
import { defineScenario } from '../../lib/scenario.mjs';
import { browserTabSlot } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/browser-tab-3',
  covers: ['windows/browser/tab-3'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return browserTabSlot(guest, 3);
  },
});
