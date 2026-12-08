import { defineScenario } from '../../lib/scenario.mjs';
import { mixerFxSlot } from '../../lib/mixer.mjs';

export default defineScenario({
  id: 'windows/mixer-fx-slot',
  covers: ['windows/mixer/fx-slot'],
  displays: ['4k-dpr1'],
  ownPage: true,
  run: mixerFxSlot,
});
