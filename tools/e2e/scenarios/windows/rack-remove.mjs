import { defineScenario } from '../../lib/scenario.mjs';
import { rackRemove } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/rack-remove',
  covers: ['windows/rack/remove'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return rackRemove(guest);
  },
});
