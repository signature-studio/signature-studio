// topbar/view-locate-probe (Issue #2726): finds the drawn parts of the top bar from its picture, with no press. The top bar has two rows (y 0-41 and 41-82). In each row the background is the most
// frequent colour, and a block is a run of x columns that hold a pixel of another colour; the centre of a block is the centre of its box. A frame row (more than half of its width differs
// from the background: a rule across the bar, which the picture has at y 0, 41 and 81) is left out of the column test; with it, every column would be drawn and a row would be one block.
// The window at the centre is the last visible child of the window table that holds it: the table lists the children in creation order, not in z-order (the rule of lib/input.mjs topmostAt).
// A probe: it covers no feature and presses nothing. ok needs at least one block in the picture.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { picture, windowTable } from '../../lib/common.mjs';
import { rowBlocks } from './_view-button.mjs';

const BANDS = [['upper', 0, 41], ['lower', 41, 82]];

const hex = (v) => `#${v.toString(16).padStart(6, '0')}`;
const holds = (r, x, y) => r !== null && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

export default defineScenario({
  id: 'topbar/view-locate-probe',
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const pic = await picture(guest);
    const t = await windowTable(guest);
    const kids = t.children.filter((c) => c.vis).map((c) => ({ c, r: absoluteRect(t, c.lid) }));
    const rows = BANDS.map((b) => rowBlocks(pic, b));
    const results = [];
    for (const row of rows) for (const b of row.blocks) {
      const cx = Math.floor((b.x0 + b.x1) / 2), cy = Math.floor((b.y0 + b.y1) / 2);
      const hits = kids.filter((k) => holds(k.r, cx, cy));
      const front = hits.length > 0 ? hits[hits.length - 1] : null;
      results.push({
        probe: 'topbar/view-locate-probe', band: b.band, x: [b.x0, b.x1], y: [b.y0, b.y1], centre: { x: cx, y: cy },
        lid: front ? front.c.lid : 'none', cls: front ? front.c.cls : 'none', rect: front ? front.r : 'none', holders: hits.length,
      });
    }
    const total = results.length;
    const sides = rows.map((r) => `${r.band} ${r.blocks.length} blocks, background ${r.background === null ? 'none' : `${hex(r.background)} (${(r.share * 100).toFixed(1)}% of the row)`}`).join('; ');
    const onWindow = results.filter((r) => r.lid !== 'none').length;
    const frames = rows.map((r) => `${r.band} ${r.frames.length ? `y ${r.frames.join(', ')}` : 'none'}`).join('; ');
    const notes = [`picture ${pic.w}x${pic.h}; rows ${BANDS.map(([b, y0, y1]) => `${b} y ${y0}-${y1}`).join(', ')}; ${sides}`, `frame rows left out of the column test: ${frames}`];
    if (total > 0) notes.push(`blocks ${total} (upper ${rows[0].blocks.length}, lower ${rows[1].blocks.length}); the centre is on a visible child window in ${onWindow}, on none in ${total - onWindow}`);
    else notes.push(`ok false: no block (a run of columns with a pixel of another colour than its row's background) in either row of the top bar, so no part is located`);
    return { ok: total > 0, engineState: (await guest.state())?.state ?? null, notes, results };
  },
});
