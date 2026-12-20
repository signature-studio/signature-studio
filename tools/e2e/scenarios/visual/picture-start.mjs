// visual/picture-start: at the start, the whole picture is the golden of the start (start.tsv).
// The Browser panel's column (x 0-240) is the desk colour #05070a, not pure black: the area of a WebView2 controller takes SS_DESK_BACKGROUND until the page covers it (Issue #1483, L-080).
// The golden of that column was recorded before #1483 (pure black), so start.tsv and start.cells.tsv were refreshed for it; the 15 cells above the tolerance were all in this column.
import { defineScenario } from '../../lib/scenario.mjs';
import { pictureStart } from '../../lib/visual.mjs';

export default defineScenario({
  id: 'visual/picture-start',
  covers: ['visual/picture/start'],
  displays: ['4k-dpr1'],
  expectFail: null,
  run: (ctx) => pictureStart(ctx),
});
