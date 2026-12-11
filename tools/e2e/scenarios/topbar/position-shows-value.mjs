import { defineScenario } from '../../lib/scenario.mjs';
import { positionValue } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/position-shows-value',
  covers: ['topbar/value/position'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return positionValue(guest);
  },
});
