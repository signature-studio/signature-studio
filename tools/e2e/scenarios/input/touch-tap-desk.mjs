// input/touch-tap-desk: a tap on the desk reaches the engine as a left button down and up at the place.
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';

export default defineScenario({
  id: 'input/touch-tap-desk',
  covers: ['input/touch/tap'],
  async run(ctx) {
    const mark = await I.markSeq(ctx.page);
    const result = await I.touchTap(ctx, 'desk');
    const buttons = (await I.recordsSince(ctx.page, mark)).filter((r) => r.desc.startsWith('button L '));
    const { gw, gh } = await ctx.guest.desk();
    const x = Math.floor(gw * 0.5), y = Math.floor(gh * 0.5);
    const pair = buttons.length === 2 && ['down', 'up'].every((kind, i) =>
      buttons[i].processed && !buttons[i].dropped && buttons[i].desc === I.btnDesc('left', kind, x, y));
    return { ...result, ok: result.ok && pair, notes: [...result.notes, `exactly one left-button pair: ${pair}`] };
  },
});
