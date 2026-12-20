// windows/piano-note-redo: a click adds a note; Ctrl+Z takes it back and Edit > Redo does it again: the grid is the picture with the note once more.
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
