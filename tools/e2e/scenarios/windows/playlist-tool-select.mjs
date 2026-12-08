import { defineScenario } from '../../lib/scenario.mjs';
import { playlistTool } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/playlist-tool-select',
  covers: ['windows/playlist/tool-select'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return playlistTool(guest, true);
  },
});
