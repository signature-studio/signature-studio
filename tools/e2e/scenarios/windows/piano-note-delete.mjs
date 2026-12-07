// windows/piano-note-delete: a right-click on a note of the Piano roll deletes it: the grid is the picture it was before the note.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoNoteDelete } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-note-delete',
  covers: ['windows/piano/note-delete'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return pianoNoteDelete(guest);
  },
});
