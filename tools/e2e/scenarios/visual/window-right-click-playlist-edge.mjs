// visual/window-right-click-playlist-edge: the drop-down of the Playlist (right-click on the playlist): its four edges are sharp and 2 device px wide at most.
// Measured (Issue #2388, reproduced in attempt 44 and at HEAD on 2026-12-24, 4k-dpr1): TQuickPopupMenuWindow at 878,147 103x96; contrast left 123, right 135, top 123, bottom 135; frame 2 device px and band 0 on all four sides.
// The Issue #1496 run (2026-11-26) read the top side as 3 device px; the run above reads 2 device px. The cause of the change is not established.
// visual/diag-right-click-playlist-frame reads the top side as 12 luminances from y 141 to y 152: [70, 70, 70, 70, 70, 70, 28, 28, 193, 193, 193, 193]. TQuickPopupMenuWindow is not a target of the contrast frame in worker.ts; the existing popup surface, composited in glass mode, already yields a passing edge without a second frame. The exact source of the two dark rows within that surface is not identified.
import { defineScenario } from '../../lib/scenario.mjs';
import { windowEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/window-right-click-playlist-edge',
  covers: ['visual/edge/right-click-playlist'],
  displays: ['4k-dpr1'],
  expectFail: null,
  run: (ctx) => windowEdge(ctx, "right-click-playlist"),
});
