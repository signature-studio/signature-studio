import { defineScenario } from '../../lib/scenario.mjs';
import { mixerMeter } from '../../lib/mixer.mjs';

export default defineScenario({
  id: 'windows/mixer-meter',
  covers: ['windows/mixer/meter'],
  displays: ['4k-dpr1'],
  ownPage: true,
  run: mixerMeter,
});
