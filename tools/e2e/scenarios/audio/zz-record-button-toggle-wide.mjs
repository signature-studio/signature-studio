// Check the record button toggle and restoration over the wider region.
import { defineScenario } from '../../lib/scenario.mjs';
import { checkRecordToggle } from './_record-toggle.mjs';

export default defineScenario({
  id: 'audio/zz-record-button-toggle-wide',
  covers: ['audio/transport/record-toggle'],
  displays: ['4k-dpr1'],
  run: (ctx) => checkRecordToggle(ctx, 20),
});
