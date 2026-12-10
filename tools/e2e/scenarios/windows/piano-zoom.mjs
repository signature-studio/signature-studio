// windows/piano-zoom: Ctrl + wheel over the Piano roll's grid zooms it: the grid's picture changes.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoZoom } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-zoom',
  covers: ['windows/piano/zoom'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return pianoZoom(guest);
  },
});
