// visual/language-fr-edge: language fr: the Settings window's edges are sharp.
import { defineScenario } from '../../lib/scenario.mjs';
import { languageEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/language-fr-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  run: (ctx) => languageEdge(ctx, "fr"),
});
