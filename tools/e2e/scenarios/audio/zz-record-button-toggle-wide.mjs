// The ID sorts last (zz-) in the audio shard.
// audio/zz-record-button-toggle-wide: the record button toggle, the region read wider. Check: record-toggle (lib/audio.mjs). The display is 4k-dpr1: the output's numbers do not depend on the DPR.
import { defineScenario } from '../../lib/scenario.mjs';
import { runCheck } from '../../lib/audio.mjs';

export default defineScenario({
  id: 'audio/zz-record-button-toggle-wide',
  covers: ['audio/transport/record-toggle'],
  displays: ['4k-dpr1'],
  run: (ctx) => runCheck(ctx, 'record-toggle', { r: 20 }),
});
