// settings/language-vi: settings/language/vi (languageRun). item of the drop-down, DPR 1.
import { defineScenario } from '../../lib/scenario.mjs';
import * as S from '../../lib/settings.mjs';
import { captionAfterChoice } from './_language-caption.mjs';

export default defineScenario({
  id: 'settings/language-vi',
  covers: ["settings/language/vi"],
  displays: ["4k-dpr1"],
  expectFail: null,
  expectStop: null,
  ownPage: true,
  async run(ctx) {
    return captionAfterChoice(ctx, await S.languageRun(ctx, 6), 'vi');
  },
});
