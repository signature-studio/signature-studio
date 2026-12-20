// topbar/probe-toolbar-colours (Issue #2732): reads the top bar's band (x 300-1099, y 4-35 of the 4k guest: 800 x 32 px) twice, 1 s apart, with no input, and lists the band's colours from the picture.
// A probe: it covers no feature and judges no block (the rule for the blocks is set after these readings, Issue #2727). ok needs two readings, both of the 800 x 32 band.
import { defineScenario } from '../../lib/scenario.mjs';
import { picture } from '../../lib/common.mjs';
import { clipRect } from '../../lib/picture.mjs';
import { sleep } from '../../lib/flow.mjs';

const BAND = { x: 300, y: 4, w: 800, h: 32 };
// the known points of Issue #2727 (the row y = 19), and the rows whose colours are listed
const KNOWN_X = [680, 713, 750];
const KNOWN_Y = 19;
const ROWS = [12, 19, 27];
const LIST_MAX = 200;
const GAP_MS = 1000;

const colourAt = (pic, x, y) => {
  const i = y * pic.stride + 4 * x;
  return (pic.bytes[i] << 16) | (pic.bytes[i + 1] << 8) | pic.bytes[i + 2];
};
const hex = (c) => `#${c.toString(16).padStart(6, '0')}`;

/** the runs of equal keys from the left: { i, j, key } (the indices i and j are both in the run) */
function runsOf(keys) {
  const out = [];
  for (let i = 0; i < keys.length;) {
    let j = i;
    while (j + 1 < keys.length && keys[j + 1] === keys[i]) j++;
    out.push({ i, j, key: keys[i] });
    i = j + 1;
  }
  return out;
}

/** the items, at most LIST_MAX of them listed, with the count of all of them */
const capped = (items) => ({ total: items.length, listed: items.slice(0, LIST_MAX) });

/** one reading of the band: the background candidate (the most frequent colour), each column's count of pixels that differ from it, the intervals of columns with one, and the rows' runs */
function readBand(pic) {
  const c = clipRect(pic, BAND);
  const sized = c !== null && c[2] - c[0] === BAND.w && c[3] - c[1] === BAND.h;
  if (!sized) return { picture: [pic.w, pic.h], sized, bg: null, bgShare: null, colDiff: null, columns: null, known: null, rows: null };
  const pix = [];
  const freq = new Map();
  for (let dy = 0; dy < BAND.h; dy++) {
    const line = [];
    for (let dx = 0; dx < BAND.w; dx++) {
      const col = colourAt(pic, BAND.x + dx, BAND.y + dy);
      line.push(col);
      freq.set(col, (freq.get(col) ?? 0) + 1);
    }
    pix.push(line);
  }
  let bg = -1, bgN = 0;
  for (const [col, n] of freq) if (n > bgN) { bg = col; bgN = n; }
  const colDiff = new Array(BAND.w).fill(0);
  for (const line of pix) line.forEach((col, dx) => { if (col !== bg) colDiff[dx]++; });
  const columns = capped(runsOf(colDiff.map((n) => n > 0)).filter((r) => r.key)
    .map((r) => ({ x0: BAND.x + r.i, x1: BAND.x + r.j, max: Math.max(...colDiff.slice(r.i, r.j + 1)) })));
  const known = KNOWN_X.map((x) => ({ x, y: KNOWN_Y, colour: hex(pix[KNOWN_Y - BAND.y][x - BAND.x]), diff: colDiff[x - BAND.x] }));
  const rows = ROWS.map((y) => ({ y, runs: capped(runsOf(pix[y - BAND.y]).map((r) => ({ x0: BAND.x + r.i, x1: BAND.x + r.j, colour: hex(r.key) }))) }));
  return { picture: [pic.w, pic.h], sized, bg: hex(bg), bgShare: Math.round((bgN / (BAND.w * BAND.h)) * 10000) / 10000, colDiff, columns, known, rows };
}

const more = (c) => (c.total > c.listed.length ? ` (${c.total - c.listed.length} more not listed)` : '');

/** the notes of one reading */
function readNotes(n, r) {
  const head = `read ${n}: picture ${r.picture.join('x')}; band ${r.sized ? `${BAND.w} x ${BAND.h}` : `NOT ${BAND.w} x ${BAND.h}, not analysed`}`;
  if (!r.sized) return [head];
  return [
    `${head}; background candidate ${r.bg} (${(r.bgShare * 100).toFixed(2)}% of the band's pixels)`,
    `read ${n}: columns with a differing pixel: ${r.columns.total} intervals${more(r.columns)}: ${r.columns.listed.map((i) => `x ${i.x0}-${i.x1} max ${i.max}`).join('; ') || 'none'}`,
    `read ${n}: known points: ${r.known.map((k) => `x=${k.x} y=${k.y} ${k.colour} differing ${k.diff}`).join('; ')}`,
    ...r.rows.map((row) => `read ${n}: row y=${row.y}: ${row.runs.total} runs${more(row.runs)}: ${row.runs.listed.map((u) => `x ${u.x0}-${u.x1} ${u.colour}`).join('; ') || 'none'}`),
  ];
}

export default defineScenario({
  id: 'topbar/probe-toolbar-colours',
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const first = readBand(await picture(guest));
    await sleep(GAP_MS);
    const second = readBand(await picture(guest));
    const engineState = (await guest.state())?.state ?? null;
    const ok = first.sized && second.sized;
    const changed = ok ? first.colDiff.filter((n, dx) => n !== second.colDiff[dx]).length : null;
    const notes = [
      `picture: the guest's picture as the page keeps it (lib/common.mjs picture; no input, no focus); band x ${BAND.x}-${BAND.x + BAND.w - 1}, y ${BAND.y}-${BAND.y + BAND.h - 1} (${BAND.w} x ${BAND.h} px) of the 4k guest; read 1, a ${GAP_MS} ms wait, read 2; the background candidate is the most frequent colour of the band`,
      ...readNotes(1, first),
      ...readNotes(2, second),
      ok
        ? `stability: ${changed} of ${BAND.w} columns have another differing-pixel count in read 2 than in read 1; the background candidates are ${first.bg === second.bg ? 'the same' : 'different'}`
        : `ok false: a read is not the ${BAND.w} x ${BAND.h} band (${[first, second].filter((r) => !r.sized).length} of 2 reads)`,
    ];
    const row = { probe: 'topbar/probe-toolbar-colours', band: BAND, gapMs: GAP_MS, reads: [first, second], stableColumnsChanged: changed, ok };
    return { ok, engineState, notes, results: [row] };
  },
});
