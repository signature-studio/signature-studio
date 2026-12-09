// visual/language-ko-topbar: language ko: the top bar's picture is the golden of the language (language.tsv). The language is applied at a restart: the page is loaded again after the choice, and the picture is taken then.
import { defineScenario } from '../../lib/scenario.mjs';
import { languageTopbar } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/language-ko-topbar',
  covers: ['visual/language/ko'],
  displays: ['4k-dpr1'],
  ownPage: true,
  run: (ctx) => languageTopbar(ctx, "ko"),
});
