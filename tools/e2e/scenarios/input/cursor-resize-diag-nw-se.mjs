// The Piano roll's north-west and south-east corners show the guest's NW-SE resize cursor.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoRollResizeCursors } from './_cursor-checks.mjs';

export default defineScenario({
  id: 'input/cursor-resize-diag-nw-se',
  covers: ['input/cursor/resize-diag-nw-se'],
  run: (ctx) => pianoRollResizeCursors(ctx, ['NW', 'SE']),
});
