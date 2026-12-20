// visual/dpr-2-edge: device pixel ratio 2 (the row starts at ratio 2: FL takes its scale when it starts, #1348): the Settings window's edges are sharp.
// Open (#2674, measured 2026-12-20 at ratio 2): the right side's contrast is 9 (the criterion is 20) and the top side's frame is 3 device px (the criterion is 2).
import { defineScenario } from '../../lib/scenario.mjs';
import { dprEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/dpr-2-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['dpr:2'],
  expectFail: 'new',
  run: (ctx) => dprEdge(ctx, 2),
});
