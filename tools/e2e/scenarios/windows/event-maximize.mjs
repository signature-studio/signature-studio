// windows/event-maximize: the Event editor (the Piano roll, TEventEditForm) is maximized by the "□" button of its caption bar: its rectangle fills the main form (the desk).
import { defineScenario } from '../../lib/scenario.mjs';
import { eventMaximize } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/event-maximize',
  covers: ['windows/op/maximize'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  // new: the product maximizes the Piano roll (a child of window 16, TWPControl) to its parent's client area (lift/runtime/ss_win.c get_min_max_info, Issue #1955).
  // Measured on 4k-dpr1 (Issue #1955): 1658,290 2078x1662 before, 372,82 3468x2078 after (the parent's client area); the desk is 0,0 3840x2160.
  // The locked judge (lib/windows.mjs eventMaximize) compares it with the desk, so the scenario still fails. The judge and this mark change together in a harness PR:
  // tools/e2e/test/coverage.test.mjs (locked) asserts expectFail 'new'.
  expectFail: 'new',
  async run({ guest }) {
    return eventMaximize(guest);
  },
});
