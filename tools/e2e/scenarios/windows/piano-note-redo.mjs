// windows/piano-note-redo: Ctrl+Z twice should undo and restore the note in the grid.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoRedo } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-note-redo',
  covers: ['windows/piano/redo'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return pianoRedo(guest);
  },
});
