// visual/window-tedgebrowser-golden: the Browser panel (TEdgeBrowser, the web view of the Browser): its picture is the golden of the window (window.tsv).
// The web view of the Browser panel is the desk colour #05070a (RGB 5, 7, 10), not pure black: the area of a WebView2 controller takes SS_DESK_BACKGROUND (Issue #1483, L-080).
// The golden of tedgebrowser@dpr1 was recorded before #1483 (pure black); window.tsv and window.cells.tsv were refreshed for it (every cell is 05070a).
import { defineScenario } from '../../lib/scenario.mjs';
import { windowGolden } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/window-tedgebrowser-golden',
  covers: ['visual/window/tedgebrowser'],
  displays: ['4k-dpr1'],
  expectFail: null,
  run: (ctx) => windowGolden(ctx, "tedgebrowser"),
});
