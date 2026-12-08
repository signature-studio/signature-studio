// windows/playlist-track: a click on track 4's name moves the track's frame at the grid's left edge from track 2 to track 4; the name is read as ink.
import { defineScenario } from '../../lib/scenario.mjs';
import { playlistTrack } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/playlist-track',
  covers: ['windows/playlist/track'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return playlistTrack(guest);
  },
});
