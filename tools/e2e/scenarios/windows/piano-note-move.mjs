// windows/piano-note-move: a note of the Piano roll dragged along the grid: its old place is empty and the note is at the new place.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoNoteMove } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-note-move',
  covers: ['windows/piano/note-move'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return pianoNoteMove(guest);
  },
});
