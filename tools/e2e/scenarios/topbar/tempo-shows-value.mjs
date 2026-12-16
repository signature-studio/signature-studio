import { defineScenario } from '../../lib/scenario.mjs';
import { tempoValue } from './_values.mjs';

export default defineScenario({
  id: 'topbar/tempo-shows-value',
  covers: ['topbar/value/tempo'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return tempoValue(guest);
  },
});
