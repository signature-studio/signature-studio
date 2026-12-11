// visual/language-fr-settings: language fr: the Settings window's picture is the golden of the language (language.tsv). The language is applied at a restart: the page is loaded again after the choice, and the picture is taken then.
import { defineScenario } from '../../lib/scenario.mjs';
import { languageSettings } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/language-fr-settings',
  covers: ['visual/language/fr'],
  displays: ['4k-dpr1'],
  ownPage: true,
  run: (ctx) => languageSettings(ctx, "fr"),
});
