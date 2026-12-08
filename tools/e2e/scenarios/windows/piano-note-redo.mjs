// windows/piano-note-redo: a click adds a note; Ctrl+Z takes it back and Edit > #1 does it again: the grid is the picture with the note once more.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoRedo } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-note-redo',
  covers: ['windows/piano/redo'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  // new: in the area's shared page, after the note delete (windows/piano-note-delete runs first), Edit > #1 brings back the deleted note, not the one taken back by Ctrl+Z
  // (one note's pixels restored, and the picture differs from the added note's by two notes). Alone in its page it passes.
  expectFail: 'new',
  async run({ guest }) {
    return pianoRedo(guest);
  },
});
