// settings/language-es: settings/language/es (languageChoose). item of the drop-down, DPR 1.
import { defineScenario } from '../../lib/scenario.mjs';
import { languageChoose } from './_language.mjs';

export default defineScenario({
  id: 'settings/language-es',
  covers: ["settings/language/es"],
  displays: ["4k-dpr1"],
  expectFail: null,
  expectStop: null,
  ownPage: true,
  run(ctx) {
    return languageChoose(ctx, 2);
  },
});
