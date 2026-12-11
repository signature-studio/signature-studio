// topbar/hint-tooltip: the pointer resting on a top bar part shows the hint: the top bar's picture changes, and the pointer's leaving brings it back (lib/input.mjs hintCase).
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';

export default defineScenario({
  id: 'topbar/hint-tooltip',
  covers: ['topbar/hint/tooltip'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  run: (ctx) => I.hintCase(ctx, 'shows'),
});
