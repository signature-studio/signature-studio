// input/key-alt-f8-plugin-list: Alt+F8 opens the plugin list (a top-level TPlugListForm window), as F8 alone does.
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';

export default defineScenario({
  id: 'input/key-alt-f8-plugin-list',
  covers: ['input/key/alt'],
  run: (ctx) => I.altF8(ctx),
});
