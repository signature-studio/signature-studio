// Boot the engine at DPR 1.25: changing the browser DPR after startup does not change the guest DPI.
import { defineScenario } from '../../lib/scenario.mjs';
import { dprEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/dpr-1-25-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['dpr:1.25'],
  run: (ctx) => dprEdge(ctx, 1.25),
});
