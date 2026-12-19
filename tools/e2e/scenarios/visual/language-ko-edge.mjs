// visual/language-ko-edge: language ko: the Settings window's edges are sharp.
import { defineScenario } from '../../lib/scenario.mjs';
import { languageEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/language-ko-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  run: (ctx) => languageEdge(ctx, "ko"),
});
