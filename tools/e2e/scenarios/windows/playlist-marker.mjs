// windows/playlist-marker: a click on the ruler strip (bar 6): the ruler's picture changes at that bar.
import { defineScenario } from '../../lib/scenario.mjs';
import { playlistMarker } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/playlist-marker',
  covers: ['windows/playlist/marker'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return playlistMarker(guest);
  },
});
