import { defineScenario } from '../../lib/scenario.mjs';
import { playlistTool } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/playlist-tool-draw',
  covers: ['windows/playlist/tool-draw'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return playlistTool(guest, false);
  },
});
