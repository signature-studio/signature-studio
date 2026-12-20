// visual/dpr-3-edge: device pixel ratio 3 (the row starts at ratio 3: FL takes its scale when it starts, #1348): the Settings window's edges are sharp.
// Open (#2674, measured 2026-12-20 at ratio 3): the right side's contrast is 9 (the criterion is 20).
import { defineScenario } from '../../lib/scenario.mjs';
import { dprEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/dpr-3-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['dpr:3'],
  expectFail: 'new',
  run: (ctx) => dprEdge(ctx, 3),
});
