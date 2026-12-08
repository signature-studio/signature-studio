// windows/playlist-zoom: Ctrl + wheel over the grid (2 notches) zooms it in: the bars' width changes, so the grid's picture changes. The zoom is not taken back.
import { defineScenario } from '../../lib/scenario.mjs';
import { playlistZoom } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/playlist-zoom',
  covers: ['windows/playlist/zoom'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return playlistZoom(guest);
  },
});
