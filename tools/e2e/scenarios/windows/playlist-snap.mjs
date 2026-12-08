// windows/playlist-snap: the snap drop-down (Line, in the main toolbar) is opened and the item below is chosen: its label changes; the first item is chosen again.
import { defineScenario } from '../../lib/scenario.mjs';
import { playlistSnap } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/playlist-snap',
  covers: ['windows/playlist/snap'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return playlistSnap(guest);
  },
});
