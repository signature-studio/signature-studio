// windows/piano-note-tool-select: Shift+E and drag highlights the existing note without drawing new notes.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoSelectDrag } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-note-tool-select',
  covers: ['windows/piano/tool-select'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return pianoSelectDrag(guest);
  },
});
