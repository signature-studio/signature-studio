// visual/dpr-2-5-edge: device pixel ratio 2.5 (the row starts at ratio 2.5: FL takes its scale when it starts, #1348): the Settings window's edges are sharp.
// Open (#2674, measured 2026-12-20 at ratio 2.5): the right side's contrast is -9 and the top side's is -1 (the criterion is 20 or more in magnitude).
import { defineScenario } from '../../lib/scenario.mjs';
import { dprEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/dpr-2-5-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['dpr:2.5'],
  expectFail: 'new',
  run: (ctx) => dprEdge(ctx, 2.5),
});
