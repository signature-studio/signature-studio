// visual/language-zh-edge: the Settings window's edges are sharp after selecting Chinese, before restart.
import { defineScenario } from '../../lib/scenario.mjs';
import { languageEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/language-zh-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  run: (ctx) => languageEdge(ctx, "zh"),
});
