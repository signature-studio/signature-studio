// audio/time-signature-wheel: the Numerator of the time settings (Options > Project general settings) changes the beats of a bar, and the notch back gives the count again.
// Check: time-signature (lib/audio.mjs): the metronome's accents are the bars (beatsPerBar). The display is 4k-dpr1: the output's numbers do not depend on the DPR.
import { defineScenario } from '../../lib/scenario.mjs';
import { runCheck } from '../../lib/audio.mjs';

export default defineScenario({
  id: 'audio/time-signature-wheel',
  covers: ['audio/transport/time-signature'],
  displays: ['4k-dpr1'],
  expectFail: null,
  run: (ctx) => runCheck(ctx, 'time-signature'),
});
