// topbar/probe-toolbar-row (Issue #2727): lists the blocks of the top bar's band (x 300-1099, y 4-35 of the 4k guest) from its picture, with no window table, and left-clicks each block's centre.
// The toolbar's background shows through in the gaps between controls. Vote for it using solid columns only: a band-wide pixel vote favours the wide panel interiors instead and bridges the gaps.
// A click is measured as in lib/audio.mjs clickChangesPicture (28 x 28 box, pointer away, 500 ms settle), but the second click is conditional and popup-like changes are checked in the same pictures.
// A probe: it covers no feature. ok needs each known point (Precount (680,19), Loop record (713,19), Metronome (750,19)) within 8 px of a listed block centre.
import { defineScenario } from '../../lib/scenario.mjs';
import { picture } from '../../lib/common.mjs';
import { PLACE, TIME_REGION, boxAt, playStop, rest } from '../../lib/audio.mjs';
import { changedCount, clipRect, regionHash } from '../../lib/picture.mjs';
import { sleep } from '../../lib/flow.mjs';

const BAND = { x: 300, y: 4, w: 800, h: 32 };
const KNOWN = [
  { name: 'Precount', ...PLACE.countIn },
  { name: 'Loop record', ...PLACE.loop },
  { name: 'Metronome', ...PLACE.metronome },
];
const TOL = 8;
/** Largest channel difference from the background that still counts as background in a gap (a few levels of noise; the thinnest divider line is about 22). */
const BG_TOL = 8;
const SETTLE_MS = 500;

const hex = (c) => `#${c.toString(16).padStart(6, '0')}`;
/** The largest channel difference between two colours (0xRRGGBB). */
const levels = (a, b) => Math.max(Math.abs((a >> 16) - (b >> 16)), Math.abs(((a >> 8) & 255) - ((b >> 8) & 255)), Math.abs((a & 255) - (b & 255)));

/** One vote per solid column, not one vote per pixel. The coordinates being checked do not participate in the vote. */
function readBand(pic) {
  const votes = new Map();
  const columns = [];
  for (let dx = 0; dx < BAND.w; dx++) {
    const colours = [];
    for (let dy = 0; dy < BAND.h; dy++) {
      const i = (BAND.y + dy) * pic.stride + 4 * (BAND.x + dx);
      colours.push((pic.bytes[i] << 16) | (pic.bytes[i + 1] << 8) | pic.bytes[i + 2]);
    }
    columns.push(colours);
    if (colours.every((c) => c === colours[0])) votes.set(colours[0], (votes.get(colours[0]) ?? 0) + 1);
  }
  let background = null, support = 0;
  for (const [colour, n] of votes) if (n > support) { background = colour; support = n; }
  return { columns, background, support };
}

/** Runs of non-background columns, with the bounding box of the non-background pixels in each run. A pixel within BG_TOL of the background is background, so noise in a gap does not join two controls. */
function blocksOf(columns, background) {
  if (background === null) return [];
  const far = (c) => levels(c, background) > BG_TOL;
  const marks = columns.map((col) => {
    const first = col.findIndex(far);
    return first < 0 ? null : { first, last: col.findLastIndex(far) };
  });
  const blocks = [];
  for (let i = 0; i < marks.length;) {
    if (!marks[i]) { i++; continue; }
    let j = i;
    let { first, last } = marks[i];
    while (marks[j + 1]) {
      j++;
      first = Math.min(first, marks[j].first);
      last = Math.max(last, marks[j].last);
    }
    const x0 = BAND.x + i, x1 = BAND.x + j;
    blocks.push({ n: blocks.length + 1, x0, x1, w: x1 - x0 + 1, cx: Math.round((x0 + x1) / 2), cy: BAND.y + Math.round((first + last) / 2) });
    i = j + 1;
  }
  return blocks;
}

const near = (b, k) => Math.abs(b.cx - k.x) <= TOL && Math.abs(b.cy - k.y) <= TOL;

/** Look for a dense overlay below the anchor, or in the centre where the Recording prompt appears. A toolbar highlight, playhead or small glyph update does not fill these patches. */
function popupLike(before, after, { x }) {
  const centre = boxAt({ x: Math.floor(before.w / 2), y: Math.floor(before.h / 2) }, 32);
  if (changedCount(before, after, centre) > centre.w * centre.h * 0.75) return true;
  const w = 32, h = 8;
  return [x - w, x, x + w].some((left) => [44, 52].every((y) =>
    changedCount(before, after, { x: left, y, w, h }) > w * h / 2));
}

/** Take each hash before dismissing a popup. Dismiss a first-click popup before clicking again so the second click cannot select a menu item. */
async function pressBlock(guest, p) {
  const box = boxAt(p);
  await rest(guest);
  const before = await picture(guest);
  const hash = regionHash(before, box);
  const clickAndRead = async () => {
    await guest.click(p.x, p.y);
    await rest(guest);
    await sleep(SETTLE_MS);
    const after = await picture(guest);
    const same = regionHash(after, box) === hash;
    const popup = popupLike(before, after, p);
    if (popup) {
      await guest.escape();
      await sleep(SETTLE_MS);
    }
    return { same, popup, timeChanged: regionHash(after, TIME_REGION) !== regionHash(before, TIME_REGION) };
  };
  const first = await clickAndRead();
  const second = first.same ? null : await clickAndRead();
  // A Play click can leave the transport running after the repeat. Stop it before other probes (notably Record) if the time display moved and the click did not undo the change.
  if (second && !second.same && !second.popup && second.timeChanged) await playStop(guest);
  return { changed: !first.same, restored: second?.same ?? null, popupDismissals: Number(first.popup) + Number(second?.popup ?? false) };
}

export default defineScenario({
  id: 'topbar/probe-toolbar-row',
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const pic = await picture(guest);
    const c = clipRect(pic, BAND);
    const engineState = (await guest.state())?.state ?? null;
    if (!c || c[2] - c[0] !== BAND.w || c[3] - c[1] !== BAND.h) {
      return { ok: false, engineState, notes: [`band ${BAND.w} x ${BAND.h} is not in the picture (${pic.w} x ${pic.h}); nothing is listed`], results: [] };
    }
    const { columns, background, support } = readBand(pic);
    const blocks = blocksOf(columns, background);
    const known = KNOWN.map((k) => {
      const hits = blocks.filter((b) => near(b, k));
      const nearest = blocks.reduce((a, b) => (a === null || Math.hypot(b.cx - k.x, b.cy - k.y) < Math.hypot(a.cx - k.x, a.cy - k.y) ? b : a), null);
      return { ...k, hits, nearest };
    });
    const edge = blocks.filter((b) => b.x1 === BAND.x + BAND.w - 1);
    const rows = [];
    for (const b of blocks) {
      const r = await pressBlock(guest, { x: b.cx, y: b.cy });
      const names = KNOWN.filter((k) => near(b, k)).map((k) => k.name);
      rows.push({ probe: 'topbar/probe-toolbar-row', block: b.n, x0: b.x0, x1: b.x1, w: b.w, cx: b.cx, cy: b.cy, ...r, known: names });
    }
    const changed = rows.filter((r) => r.changed);
    const missing = known.filter((k) => k.hits.length === 0).map((k) => k.name);
    const ok = missing.length === 0;
    const notes = [
      `picture ${pic.w} x ${pic.h}; band x ${BAND.x}-${BAND.x + BAND.w - 1}, y ${BAND.y}-${BAND.y + BAND.h - 1}; background ${background === null ? 'undetermined (no solid columns)' : `${hex(background)} (${support} solid columns)`}`,
      `blocks ${blocks.length}: ${blocks.map((b) => `#${b.n} x ${b.x0}-${b.x1} (w ${b.w}) centre ${b.cx},${b.cy}`).join('; ') || 'none'}`,
      ...edge.map((b) => `block #${b.n} reaches the band's right edge (x ${b.x1}): it may continue past the band, so its centre (${b.cx},${b.cy}) may be off`),
      ...known.map((k) => (k.hits.length
        ? `${k.name} (${k.x},${k.y}): within ${TOL} px of block #${k.hits.map((b) => b.n).join(', #')}`
        : `${k.name} (${k.x},${k.y}): no block centre within ${TOL} px (nearest ${k.nearest ? `#${k.nearest.n} (${k.nearest.cx},${k.nearest.cy}) ${Math.abs(k.nearest.cx - k.x)},${Math.abs(k.nearest.cy - k.y)} px apart` : 'none'})`)),
      changed.length
        ? `left click changed the picture in ${changed.length} of ${rows.length} blocks`
        : `left click changed no picture in ${rows.length} blocks`,
      ...changed.map((r) => `block #${r.block} (${r.cx},${r.cy}) x ${r.x0}-${r.x1}: changed; restored ${r.restored ? 'yes' : 'no'}; known point: ${r.known.join(', ') || 'none'}${r.popupDismissals ? `; Escape on ${r.popupDismissals} popup-like changes` : ''}`),
      ok ? 'each known point is within 8 px of a block centre' : `ok false: no block centre within ${TOL} px of ${missing.join(', ')}`,
    ];
    return { ok, engineState: (await guest.state())?.state ?? engineState, notes, results: rows };
  },
});
