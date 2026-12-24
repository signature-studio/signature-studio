// visual/window-tpluglistform-2-edge: the plugin list again (Alt+F8): its four edges are sharp and 2 device px wide at most.
// Not judgeable (Issue #2388, run at HEAD on 2026-12-24, 4k-dpr1): the window is TPlugListForm at 0,0 3840x2160, the whole picture, so sideProfile (lib/visual.mjs) gives null on all four sides and windowEdge measures 0 sides (it needs 2).
// The rectangle comes from the runtime's CreateWindowExW default for CW_USEDEFAULT (lift/runtime/ss_win.c: x 0, y 0, the width and height to the screen edges). Changing that default is outside this Issue, and the lib is locked (tools/e2e/lib/), so this method stays as it is. This mark stays 'new'.
// The frame is drawn: worker.ts selects TPlugListForm, and desk-gl.ts draws it opaque with the frame (mode 4). Pixels from visual/diag-tpluglistform-2-frame at HEAD (4k-dpr1, Default theme), inside 6 device px of each side, luminance from the edge inward (middle column or row):
//   with the frame: left [10, 10, 30, 30, 30, 29]; right [10, 10, 29, 30, 30, 30]; top [10, 10, 2, 3, 4, 5]; bottom [10, 10, 29, 28, 29, 29]
//   without the frame (single run at a4f43e98, not measured again): left [31, 30, 31, 31, 31, 30]; right [34, 36, 35, 36, 36, 36]; top [0, 1, 2, 4, 5, 6]; bottom [31, 33, 34, 33, 34, 34]
// The first 2 device px match the compositor frame colour (10 = vec3(0.04) x 255). The 6 px outside each side lie beyond the picture, so no edge contrast can be read.
import { defineScenario } from '../../lib/scenario.mjs';
import { windowEdge } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/window-tpluglistform-2-edge',
  covers: ['visual/edge/tpluglistform-2'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  run: (ctx) => windowEdge(ctx, "tpluglistform-2"),
});
