import { defineScenario } from '../../lib/scenario.mjs';
import { mixerInsertEditor } from '../../lib/mixer.mjs';

export default defineScenario({
  id: 'windows/mixer-insert-open',
  covers: ['windows/mixer/insert-open'],
  displays: ['4k-dpr1'],
  ownPage: true,
  run: (ctx) => mixerInsertEditor(ctx, false),
});
