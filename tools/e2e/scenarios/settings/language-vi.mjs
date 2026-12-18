// settings/language-vi: settings/language/vi (languageChoose). item of the drop-down, DPR 1.
import { defineScenario } from '../../lib/scenario.mjs';
import { languageChoose } from './_language.mjs';

export default defineScenario({
  id: 'settings/language-vi',
  covers: ["settings/language/vi"],
  displays: ["4k-dpr1"],
  expectFail: null,
  expectStop: null,
  ownPage: true,
  run(ctx) {
    return languageChoose(ctx, 6);
  },
});
