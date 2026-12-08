import { defineScenario } from '../../lib/scenario.mjs';
import { stepOpen } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/step-open',
  covers: ['windows/step/open'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return stepOpen(guest);
  },
});
