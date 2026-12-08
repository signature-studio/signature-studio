// windows/browser-tab-6: pressing strip slot 6 (the cloud tab) changes the selected tab. The runner fails the scenario on any console error; the cloud page's CSP errors are removed by webview2-surface.ts (withoutCspBlocked, Issue #1419).
import { defineScenario } from '../../lib/scenario.mjs';
import { browserTabSlot } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/browser-tab-6',
  covers: ['windows/browser/tab-6'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return browserTabSlot(guest, 6);
  },
});
