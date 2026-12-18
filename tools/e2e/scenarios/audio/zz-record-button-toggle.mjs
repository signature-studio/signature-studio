// The record button changes its picture on the first click and restores it on the second.
import { defineScenario } from '../../lib/scenario.mjs';
import { checkRecordToggle } from './_record-toggle.mjs';

export default defineScenario({
  id: 'audio/zz-record-button-toggle',
  covers: ['audio/transport/record-toggle'],
  displays: ['4k-dpr1'],
  run: (ctx) => checkRecordToggle(ctx),
});
