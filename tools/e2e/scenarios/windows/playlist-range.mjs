// windows/playlist-range: a marquee (the Select tool) over a clip selects it: the clip's picture changes to the selected colour; the clip is emptied afterwards.
import { defineScenario } from '../../lib/scenario.mjs';
import { playlistRange } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/playlist-range',
  covers: ['windows/playlist/range'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return playlistRange(guest);
  },
});
