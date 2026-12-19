// windows/piano-note-redo: a click adds a note; Ctrl+Z takes it back and Edit > Redo should restore the grid with the added note.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoRedo } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-note-redo',
  covers: ['windows/piano/redo'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  // #2537: after piano-note-delete, Edit shows "Undo piano roll delete note" first and "Redo piano roll add note" second.
  // The protected lib/windows.mjs editRedo helper sends Down once, activating Undo. At DPR 1 this changes 912 px but differs
  // from the added-note picture by 1824 px. Selecting the actual Redo in a diagnostic run returned same=0 at DPR 1, 1.5,
  // 2 and 2.83 with the existing grid checks. Update the protected selector before removing the mark; do not reorder the menu.
  expectFail: 'new',
  async run({ guest }) {
    return pianoRedo(guest);
  },
});
