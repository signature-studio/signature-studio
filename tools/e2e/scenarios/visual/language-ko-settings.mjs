// visual/language-ko-settings: language ko: the Settings window's picture is the golden of the language (language.tsv). The language is applied after a restart (closed #1395; language restart remains open): this is the screen after the choice, so it does not yet show the language.
import { defineScenario } from '../../lib/scenario.mjs';
import { languageSettings } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/language-ko-settings',
  covers: ['visual/language/ko'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  run: (ctx) => languageSettings(ctx, "ko"),
});
