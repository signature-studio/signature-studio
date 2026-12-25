// visual/window-right-click-playlist-edge: the drop-down of the Playlist (right-click on the playlist): its four edges are sharp and 2 device px wide at most.
// Measured at HEAD (Issue #2644 diagnosis, 2026-12-19; Issue #2388, 2026-12-24; 4k-dpr1): TQuickPopupMenuWindow at 878,147 103x96, glass (not a contrast-frame target); contrast 123 to 135 on the four sides, frame 2 device px, band 0.
// The Issue #1496 run (2026-11-26) read the top side as 3 device px; the later runs read 2. The two dark rows inside the top edge are not drawn by desk-gl.ts's frame (mode 4); their source is not identified.
import { defineScenario } from '../../lib/scenario.mjs';
import { windowEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/window-right-click-playlist-edge',
  covers: ['visual/edge/right-click-playlist'],
  displays: ['4k-dpr1'],
  expectFail: null,
  run: (ctx) => windowEdge(ctx, "right-click-playlist"),
});
