// page/first-frame-drawn: after the start the guest picture is drawn: fewer than half of its 64 x 64 tiles are black (lib/picture.mjs blackTiles).
import { defineScenario } from '../../lib/scenario.mjs';
import { picture } from '../../lib/common.mjs';
import { blackTiles } from '../../lib/picture.mjs';

export default defineScenario({
  id: 'page/first-frame-drawn',
  covers: ['page/module/beacon', 'page/frame/not-mostly-black'],
  async run({ guest }) {
    const pic = await picture(guest);
    const total = Math.ceil(pic.w / 64) * Math.ceil(pic.h / 64);
    const black = blackTiles(pic, 64);
    const state = (await guest.state())?.state ?? null;
    return { ok: state === 'engine-idle' && black < total / 2, engineState: state, notes: [`black tiles ${black} of ${total} (${pic.w}x${pic.h})`] };
  },
});
