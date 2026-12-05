// windows/piano-note-add: a click on the Piano roll's grid adds a note: the grid's picture changes.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoNoteAdd } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-note-add',
  covers: ['windows/piano/note-add'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return pianoNoteAdd(guest);
  },
});
