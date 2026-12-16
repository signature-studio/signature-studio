// input/key-ime-cancel: a cancelled IME composition leaves no text in the box. The composed text reaches the guest's box during the composition, and the cancel (SS_TXT_CANCEL) takes it away.
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';

export default defineScenario({
  id: 'input/key-ime-cancel',
  covers: ['input/key/ime-cancel'],
  run: (ctx) => I.imeCase(ctx, 'cancel'),
});
