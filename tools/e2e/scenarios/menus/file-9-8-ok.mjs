// menus/file-9-8-ok: File > #9 > #8 opens a window with no OK control: Enter does not close it, so it is still in the window table after OK (Enter).
import { defineScenario } from '../../lib/scenario.mjs';
import { dialogAnswer, withNote } from '../../lib/menus.mjs';

export default defineScenario({
  id: 'menus/file-9-8-ok',
  covers: ['menus/item/file-9-8'],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run(ctx) {
    return withNote(await dialogAnswer(ctx, ["File","#9","#8"], 'ok', { noOk: true }), "displays: 4k-dpr1 (one display for the item set: a scenario takes about 30 s, so 400 and more fit the shards' budget)");
  },
});
