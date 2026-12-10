// windows/piano-chord: Start creating, Generate and Accept in the chord progression editor: no error dialog, and the Piano roll's grid gets the chord notes.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoChord } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-chord',
  covers: ['windows/piano/chord'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  // The chord tool can leave its "Pending changes" box on the page; a page of its own keeps it from the Piano roll scenarios after it.
  ownPage: true,
  async run({ guest }) {
    return pianoChord(guest);
  },
});
