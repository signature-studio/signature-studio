// input/cursor-window-edge-eight: the cursor over all eight edges and corners of a sizable window is its resize cursor. Not met: the Settings window that cursorEdges measures has no WS_THICKFRAME (style 0x94000000), so its edges are client area and the guest's own cursor pictures show (N, S and the diagonals one picture, E and W another). No window in the window table after project open has WS_THICKFRAME (the Piano roll: 0x54000000), so no edge is a sizing border here.
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';

export default defineScenario({
  id: 'input/cursor-window-edge-eight',
  covers: ['input/cursor/window-edge'],
  expectFail: 'new',
  run: (ctx) => I.cursorEdges(ctx, ['N', 'S', 'E', 'W', 'NE', 'SW', 'NW', 'SE']),
});
