// visual/theme-ash-edge: theme Ash: the Settings window's edges are sharp.
import { defineScenario } from '../../lib/scenario.mjs';
import { themeEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/theme-ash-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  run: (ctx) => themeEdge(ctx, "ash"),
});
