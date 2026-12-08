import { defineScenario } from '../../lib/scenario.mjs';
import { rackSolo } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/rack-solo',
  covers: ['windows/rack/solo'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return rackSolo(guest);
  },
});
