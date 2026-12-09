// visual/language-de-topbar: language de: the top bar's picture is the golden of the language (language.tsv). The language is applied at a restart: the page is loaded again after the choice, and the picture is taken then.
import { defineScenario } from '../../lib/scenario.mjs';
import { languageTopbar } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/language-de-topbar',
  covers: ['visual/language/de'],
  displays: ['4k-dpr1'],
  ownPage: true,
  run: (ctx) => languageTopbar(ctx, "de"),
});
