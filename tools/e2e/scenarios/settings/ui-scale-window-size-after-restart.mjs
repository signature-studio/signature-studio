// settings/ui-scale-window-size-after-restart: settings/value/ui-scale-window-size (uiScaleWindowRun). DPR 1 and 2.
// The window table's size (guest px) measured on the current HEAD by a run of this scenario (Main GUI scaling set to its last item, 10 of 10):
//   row     default    after a reload (control)  before the restart  after a restart  after a second restart
//   DPR 1   668x900    668x900                   668x900             668x900          668x900
//   DPR 2   1336x1800  1336x1800                 1336x1800           1336x1800        1336x1800
// The size does not change after the restart, so `changed` is false and the check fails: a known defect (expectFail new), not a setup failure.
// A setup failure (F10, the Display panel, the drop-down) throws, so it fails even with expectFail new.
import { defineScenario } from '../../lib/scenario.mjs';
import * as S from '../../lib/settings.mjs';

export default defineScenario({
  id: 'settings/ui-scale-window-size-after-restart',
  covers: ["settings/value/ui-scale-window-size"],
  displays: ["4k-dpr1", "4k-dpr2"],
  expectFail: 'new',
  run(ctx) {
    return S.uiScaleWindowRun(ctx);
  },
});
