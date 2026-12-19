// input/cursor-resize-diag-ne-sw: over the north-east and south-west corners of a sizable window the cursor is nesw-resize. Not met: the Settings window that cursorEdges measures has no WS_THICKFRAME, so its corners are client area and show the guest's own picture (the same as its N edge). No window in the window table has WS_THICKFRAME (see input/cursor-window-edge-eight).
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';

export default defineScenario({
  id: 'input/cursor-resize-diag-ne-sw',
  covers: ['input/cursor/resize-diag-ne-sw'],
  expectFail: 'new',
  run: (ctx) => I.cursorEdges(ctx, ['NE', 'SW']),
});
