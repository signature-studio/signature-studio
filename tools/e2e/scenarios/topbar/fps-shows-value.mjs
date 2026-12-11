import { defineScenario } from '../../lib/scenario.mjs';
import { fpsValue } from '../../lib/topbar.mjs';

// Known gap ('new'): the FPS number is read only when its digits match one of the three masks in FPS_INK (58, 60, 61); any other reading is null, so the check fails.
// Measured on 4k-dpr1 (2026-12-08): 60 in every sample while the page's rAF was 35.7, 46.2 and 58.9 (another run: 81.3, 57.6, 57.6). On 2026-12-09 the display showed 98 to 109
// while rAF was 98.9 to 108.6 (window.__app.hz.hz 300), and none of those numbers is in FPS_INK. The page re-measures its rate on monitor, DPR, resize and visibility changes
// (app/src/main.ts recheckHz, app/src/engine/hz.ts). The check is written to the JSON and gates again once the digits of every value are read (the mark stays until then).

export default defineScenario({
  id: 'topbar/fps-shows-value',
  covers: ['topbar/value/fps'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  async run({ guest, page }) {
    return fpsValue(guest, page);
  },
});
