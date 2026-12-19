// topbar/rclick-song-position: a right click on the Song Position opens its drop-down; the item "Minute : Second : Centisecond" changes the shown unit (the part's picture changes).
import { defineScenario } from '../../lib/scenario.mjs';
import { valueMenuChoice } from './_value-menu.mjs';

export default defineScenario({
  id: 'topbar/rclick-song-position',
  covers: ['topbar/rclick/song-position'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return valueMenuChoice(guest, 'tquickedittoolbarpanel-9', { label: 'Song Position', at: { fx: 0.5, fy: 0.5 }, item: { fx: 0.469, fy: 0.128 } });
  },
});
