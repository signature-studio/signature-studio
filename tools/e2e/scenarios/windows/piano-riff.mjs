// windows/piano-riff: the riff machine (Piano roll > TOOLS > Riff machine) puts its notes into the Piano roll: after Accept the Piano roll's picture changes by the notes
// added (an Escape, the control, changes it by fewer), and the engine is engine-idle 3 s after. The window is the Piano roll's rectangle (the same reads as eventValue).
import { defineScenario } from '../../lib/scenario.mjs';
import { riffNotes } from '../../lib/windows.mjs';

export default defineScenario({
  id: 'windows/piano-riff',
  covers: ['windows/piano/riff'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return riffNotes(guest);
  },
});
