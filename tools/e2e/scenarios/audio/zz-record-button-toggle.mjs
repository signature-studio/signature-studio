// The ID sorts last (zz-) in the audio shard.
// audio/zz-record-button-toggle: the record button changes its picture when clicked (answering FL's native recording prompt if shown), and restores on the second click. Check: record-toggle (lib/audio.mjs). The display is 4k-dpr1: the output's numbers do not depend on the DPR.
import { defineScenario } from '../../lib/scenario.mjs';
import { runCheck } from '../../lib/audio.mjs';

export default defineScenario({
  id: 'audio/zz-record-button-toggle',
  covers: ['audio/transport/record-toggle'],
  displays: ['4k-dpr1'],
  run: (ctx) => runCheck(ctx, 'record-toggle'),
});
