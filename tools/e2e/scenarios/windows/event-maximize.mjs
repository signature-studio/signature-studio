// windows/event-maximize: the Event editor (the Piano roll, TEventEditForm) is maximized by the "□" button of its caption bar: its rectangle fills its parent workspace (TWPControl, right of the Browser and below the Toolbar; or the main form for a top-level window).
import { defineScenario } from '../../lib/scenario.mjs';
import { eventMaximize } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/event-maximize',
  covers: ['windows/op/maximize'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  // new: the "□" takes the click (it is highlighted on hover), but the Piano roll (a child of the main form) keeps its rectangle: lift/runtime/ss_win.c
  // ss_imp_ShowWindow changes a window's rectangle for a top-level window only (`top`), a child keeps the flags only. Measured on HEAD: 2078 x 1662 before and after.
  expectFail: 'new',
  async run({ guest }) {
    return eventMaximize(guest);
  },
});
