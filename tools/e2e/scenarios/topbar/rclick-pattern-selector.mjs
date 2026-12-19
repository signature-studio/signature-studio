// topbar/rclick-pattern-selector: a right click on the Pattern Selector opens its drop-down; the item "Clone" makes pattern 2 from pattern 1 (the number changes 1 -> 2: the part's picture changes).
import { defineScenario } from '../../lib/scenario.mjs';
import { valueMenuChoice } from './_value-menu.mjs';

export default defineScenario({
  id: 'topbar/rclick-pattern-selector',
  covers: ['topbar/rclick/pattern-selector'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return valueMenuChoice(guest, 'tquickedittoolbarpanel-6', { label: 'Pattern Selector', at: { fx: 0.5, fy: 0.5 }, item: { fx: 0.394, fy: 0.596 } });
  },
});
