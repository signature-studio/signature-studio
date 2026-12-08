import { defineScenario } from '../../lib/scenario.mjs';
import { mixerInsertEditor } from '../../lib/mixer.mjs';

export default defineScenario({
  id: 'windows/mixer-insert-close',
  covers: ['windows/mixer/insert-close'],
  displays: ['4k-dpr1'],
  ownPage: true,
  run: (ctx) => mixerInsertEditor(ctx, true),
});
