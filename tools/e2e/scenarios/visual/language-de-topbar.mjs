// visual/language-de-topbar: language de: the top bar's picture is the golden of the language (language.tsv). The language is applied after a restart (closed #1395; language restart remains open): this is the screen after the choice, so it does not yet show the language.
import { defineScenario } from '../../lib/scenario.mjs';
import { languageTopbar } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/language-de-topbar',
  covers: ['visual/language/de'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  run: (ctx) => languageTopbar(ctx, "de"),
});
