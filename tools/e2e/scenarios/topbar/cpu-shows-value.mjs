import { defineScenario } from '../../lib/scenario.mjs';
import { cpuValue } from '../../lib/topbar.mjs';

export default defineScenario({
  id: 'topbar/cpu-shows-value',
  covers: ['topbar/value/cpu'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return cpuValue(guest);
  },
});
