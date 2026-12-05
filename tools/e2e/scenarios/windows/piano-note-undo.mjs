// windows/piano-note-undo: Ctrl+Z after a note is added on the Piano roll takes the note back: the grid is the picture before it.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoUndo } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-note-undo',
  covers: ['windows/piano/undo'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return pianoUndo(guest);
  },
});
