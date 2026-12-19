// visual/theme-light-tangerine-edge: theme Light tangerine: the Settings window's edges are sharp.
import { defineScenario } from '../../lib/scenario.mjs';
import { themeEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/theme-light-tangerine-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  run: (ctx) => themeEdge(ctx, "light-tangerine"),
});
