// Piano roll resizes in both axes using its own client-area borders. Settings resizes only vertically.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoRollResizeCursors } from './_cursor-checks.mjs';

export default defineScenario({
  id: 'input/cursor-window-edge-eight',
  covers: ['input/cursor/window-edge'],
  run: (ctx) => pianoRollResizeCursors(ctx, ['N', 'S', 'E', 'W', 'NE', 'SW', 'NW', 'SE']),
});
