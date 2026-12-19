// topbar/rclick-tempo: a right click on the Tempo value opens its drop-down; the item "120 BPM" changes the value (the part's picture changes: 140.000 -> 120.000).
import { defineScenario } from '../../lib/scenario.mjs';
import { valueMenuChoice } from './_value-menu.mjs';

export default defineScenario({
  id: 'topbar/rclick-tempo',
  covers: ['topbar/rclick/tempo'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    // the value's digits are on the right part of the Tempo panel (the centre of the panel opens another drop-down); "120 BPM" is at 198 x 112 of the 322 x 290 drop-down (DPR 1)
    return valueMenuChoice(guest, 'tquickedittoolbarpanel-8', { label: 'Tempo', at: { fx: 0.82, fy: 0.5 }, item: { fx: 0.615, fy: 0.386 } });
  },
});
