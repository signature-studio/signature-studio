// topbar/view-locate-probe (Issue #2726): finds the drawn parts of the top bar from its picture, with no press. The top bar has two rows (y 0-41 and 41-82). In each row the background is the most
// frequent colour, and a block is a run of x columns that hold a pixel of another colour; the centre of a block is the centre of its box. A frame row (more than half of its width differs
// from the background: a rule across the bar, which the picture has at y 0, 41 and 81) is left out of the column test; with it, every column would be drawn and a row would be one block.
// The window at the centre is the last visible child of the window table that holds it: the table lists the children in creation order, not in z-order (the rule of lib/input.mjs topmostAt).
// A probe: it covers no feature and presses nothing. ok needs at least one block in the picture.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { picture, windowTable } from '../../lib/common.mjs';
import { clipRect } from '../../lib/picture.mjs';

const BANDS = [['upper', 0, 41], ['lower', 41, 82]];

const rgbAt = (pic, x, y) => {
  const i = y * pic.stride + 4 * x;
  return (pic.bytes[i] << 16) | (pic.bytes[i + 1] << 8) | pic.bytes[i + 2];
};
const hex = (v) => `#${v.toString(16).padStart(6, '0')}`;
const holds = (r, x, y) => r !== null && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

/** one row of the top bar: its background (the most frequent colour), its frame rows (left out of the column test) and its blocks, each as the box of a run of columns that differ from the background */
function rowBlocks(pic, [band, y0, y1]) {
  const c = clipRect(pic, { x: 0, y: y0, w: pic.w, h: y1 - y0 });
  if (c === null) return { band, background: null, share: 0, frames: [], blocks: [] };
  const [x0, ya, x1, yb] = c;
  const width = x1 - x0;
  const count = new Map();
  for (let y = ya; y < yb; y++) for (let x = x0; x < x1; x++) {
    const k = rgbAt(pic, x, y);
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  let background = null, most = 0;
  for (const [k, n] of count) if (n > most) { background = k; most = n; }
  const frames = new Set();
  for (let y = ya; y < yb; y++) {
    let other = 0;
    for (let x = x0; x < x1; x++) if (rgbAt(pic, x, y) !== background) other++;
    if (other > width / 2) frames.add(y);
  }
  const first = new Int32Array(pic.w).fill(-1), last = new Int32Array(pic.w).fill(-1);
  for (let x = x0; x < x1; x++) for (let y = ya; y < yb; y++) {
    if (frames.has(y) || rgbAt(pic, x, y) === background) continue;
    if (first[x] < 0) first[x] = y;
    last[x] = y;
  }
  const blocks = [];
  for (let x = x0; x < x1;) {
    if (last[x] < 0) { x++; continue; }
    const s = x;
    let top = Infinity, bottom = -1;
    for (; x < x1 && last[x] >= 0; x++) { top = Math.min(top, first[x]); bottom = Math.max(bottom, last[x]); }
    blocks.push({ band, x0: s, x1: x, y0: top, y1: bottom + 1 });
  }
  return { band, background, share: most / (width * (yb - ya)), frames: [...frames], blocks };
}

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
