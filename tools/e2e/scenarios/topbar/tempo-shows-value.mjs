import { defineScenario } from '../../lib/scenario.mjs';
import { tempoValue } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/tempo-shows-value',
  covers: ['topbar/value/tempo'],
  displays: ['4k-dpr1'],
  async run({ guest, page }) {
    return tempoValue(guest, page);
  },
});
