// The Piano roll's north-east and south-west corners show the guest's NE-SW resize cursor.
import { defineScenario } from '../../lib/scenario.mjs';
import { pianoRollResizeCursors } from './_cursor-checks.mjs';

export default defineScenario({
  id: 'input/cursor-resize-diag-ne-sw',
  covers: ['input/cursor/resize-diag-ne-sw'],
  run: (ctx) => pianoRollResizeCursors(ctx, ['NE', 'SW']),
});
