// visual/dpr-1-25-edge: device pixel ratio 1.25 (set by the page's emulation, then put back): the Settings window's edges are sharp.
import { defineScenario } from '../../lib/scenario.mjs';
import { dprEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/dpr-1-25-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  run: (ctx) => dprEdge(ctx, 1.25),
});
