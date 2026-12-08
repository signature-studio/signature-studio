// windows/playlist-tool-erase: the Delete tool (the caption's ⊘) removes a clip that the Draw tool placed: the clip's cell is read before, after the placing and after the click.
import { defineScenario } from '../../lib/scenario.mjs';
import { playlistToolErase } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/playlist-tool-erase',
  covers: ['windows/playlist/tool-erase'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    return playlistToolErase(guest);
  },
});
