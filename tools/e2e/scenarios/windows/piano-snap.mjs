// windows/piano-snap: the snap drop-down's Bar changes the Piano roll grid; its Main takes the change back.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoSnap } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-snap',
  covers: ['windows/piano/snap'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return pianoSnap(guest);
  },
});
