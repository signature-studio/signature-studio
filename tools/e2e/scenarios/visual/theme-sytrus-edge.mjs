// visual/theme-sytrus-edge: theme Sytrus: the Settings window's edges are sharp.
// Known (run 50715486641 at 95711bf9, not re-measured): the failing item is the contrast across the edge (7, 1, 7, 7 on the left, right, top, bottom; the criterion is 20). The frame (2 device px, criterion 2 or less) and the blur (0 px) pass. See docs/sytrus-settings-edge-2921.md.
import { defineScenario } from '../../lib/scenario.mjs';
import { themeEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/theme-sytrus-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  run: (ctx) => themeEdge(ctx, "sytrus"),
});
