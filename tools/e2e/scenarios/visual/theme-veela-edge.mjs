// visual/theme-veela-edge: theme Veela: the Settings window's edges are sharp.
// Marked 'new' pending live visual run verification under the T-08 |contrast| >= 20 edge criterion (features/visual.tsv).
import { defineScenario } from '../../lib/scenario.mjs';
import { themeEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/theme-veela-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  run: (ctx) => themeEdge(ctx, "veela"),
});
