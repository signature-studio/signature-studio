// windows/piano-note-tool-pencil: Shift+P switches from Select to Draw; the click adds a note in the clicked column.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoPencilClick } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-note-tool-pencil',
  covers: ['windows/piano/tool-pencil'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return pianoPencilClick(guest);
  },
});
