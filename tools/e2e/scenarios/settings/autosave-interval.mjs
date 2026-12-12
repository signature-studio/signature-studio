// settings/autosave-interval: settings/value/autosave-interval (File > Backup, the Autosave drop-down; autosaveChangeRun in lib/settings.mjs). DPR 1 (4k-dpr1).
// The places are the 4k-dpr1 guest pixels: the click at (175, 39) of the Backup panel; the value text band is 315 x 15 at (14, 32); the popup has six rows, 19.5 px each.
// Only the value text band is read (not the frame, the arrow or the popup), so the test does not depend on the label words, and it judges the pixels only.
// Judged: the popup closes after each choice; the 3rd row's band and the 4th row's band differ (the chosen value is on the screen); the 3rd row chosen
// again gives the 3rd row's band again; the engine is idle.
// Not judged here: the value after a reload. That is settings/autosave-interval-kept (expectFail new).
// ownPage: a page of its own, so the Autosave value this scenario leaves is not seen by the scenarios after it (the browser context, the test profile, is dropped at the end).
import { defineScenario } from '../../lib/scenario.mjs';
import * as S from '../../lib/settings.mjs';

export default defineScenario({
  id: 'settings/autosave-interval',
  covers: ['settings/value/autosave-interval'],
  displays: ['4k-dpr1'],
  expectFail: null,
  ownPage: true,
  run(ctx) {
    return S.autosaveChangeRun(ctx);
  },
});
