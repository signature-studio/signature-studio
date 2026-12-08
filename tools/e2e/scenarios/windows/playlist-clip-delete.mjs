// windows/playlist-clip-delete: a clip selected by the Select tool's marquee is removed by the Delete key: its cell is emptied.
import { defineScenario } from '../../lib/scenario.mjs';
import { playlistClipDelete } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/playlist-clip-delete',
  covers: ['windows/playlist/clip-delete'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return playlistClipDelete(guest);
  },
});
