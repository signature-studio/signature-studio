// topbar/click-precount: a left click changes the Precount lit button's picture, and the second click restores it (its place: lib/audio.mjs PLACE, lib/topbar.mjs litButton).
import { defineScenario } from '../../lib/scenario.mjs';
import { litButton } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/click-precount',
  covers: ['topbar/click/precount'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return litButton(guest, 'precount');
  },
});
