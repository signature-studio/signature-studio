// windows/playlist-clip-move: a clip placed on track 5 bar 4 (the Draw tool) is dragged by its middle to bar 8: the old cell is emptied and the new cell is filled.
import { defineScenario } from '../../lib/scenario.mjs';
import { playlistClipMove } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/playlist-clip-move',
  covers: ['windows/playlist/clip-move'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return playlistClipMove(guest);
  },
});
