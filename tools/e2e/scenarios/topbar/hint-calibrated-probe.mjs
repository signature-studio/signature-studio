// topbar/hint-calibrated-probe (Issue #3092): the hint's calibration first, then the drawn blocks of the top bar's two rows, each rested on, for the four command words (Undo, Save as, Render, Edit audio).
// 1. Calibration: the pointer rests on the Song Position part (TQuickEditToolbarPanel #9). Its hint "Song position" must show in the guest's memory and change the hint box's picture, with the
//    steps of topbar/hint-tooltip (a rest, a move on the part, a small move, a wait). ok is this calibration and nothing else.
// 2. Listing: the blocks of the upper row (y 0-41) and the lower row (y 41-82) are read from the picture (rowBlocks of _view-button.mjs). Each block's centre gets the same rest.
// 3. Record: for each block, each word's places in the guest's memory at rest and while the hint is raised. A word is 'appeared' when a run of text near a place holds it now and held fewer
//    runs at rest. The hint box's picture is compared with its picture at rest, and the picture is read again after the pointer leaves (restored).
// Only moves: nothing is pressed. A block with no word is a result, not a failure of the probe; the findings file is written from these results.
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';
import { picture, pixelHashRegion, windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';
import { valuePanel } from './_value-menu.mjs';
import { rowBlocks } from './_view-button.mjs';

const PART = 'tquickedittoolbarpanel-9';
const HINT = 'Song position';
const WORDS = ['Undo', 'Save as', 'Render', 'Edit audio'];
const BANDS = [['upper', 0, 41], ['lower', 41, 82]];
// the hint box and its scale, as topbar/hint-tooltip: the box is at the bottom left of the top bar, on the 41 px reference panel's scale
const REFERENCE_H = 41;
const HINT_BOX = { dx: 0, dy: 40, w: 300, h: 40 };
const REST_MS = 1600;
const TRIES = 3;
const LEAVE = [0.25, 0.5, 0.75, 1];

/** the places of one word in the guest's memory (ASCII and UTF-16LE): how many there are, and how many of them hold the word in a run of text near the place */
async function places(guest, word) {
  const t = await guest.ev(`window.__app.guestText(${JSON.stringify([word])}, 40, 1)`);
  const near = t.near ?? [];
  return { places: near.length, holding: near.filter((n) => n.runs.some((r) => String(r).includes(word))).length };
}

/** the places of each word, one read per word: the engine's text read stops at the first marker whose text has 3 lines, so the words are not read in one call */
async function readWords(guest, words) {
  const out = {};
  for (const w of words) out[w] = await places(guest, w);
  return out;
}

const moved = (before, shown, words) => words.some((w) => shown[w].places !== before[w].places || shown[w].holding !== before[w].holding);

/** the small move of a rest: 2 px right and 1 px down, or 2 px left where that would leave the guest's picture (the move stays on the desk) */
const nudge = (p, d) => ({ x: p.x + 2 < d.gw ? p.x + 2 : p.x - 2, y: p.y + 1 < d.gh ? p.y + 1 : p.y - 1 });

/** the pointer leaves a part in steps, as a hand does: the engine clears the hint on the move after the one that leaves the part */
async function leave(guest, from, to) {
  for (const f of LEAVE) await guest.move(await guest.pointAt(Math.round(from.x + (to.x - from.x) * f), Math.round(from.y + (to.y - from.y) * f)));
}

/**
 * One rest on a point, with the pointer at `away` before it. The box and the words are read at rest; then the pointer rests on `at` (a move on the point, a small move, a wait), up to
 * TRIES times while no word's places have changed; then the box and the words are read while the hint is raised. The pointer leaves in steps, and after REST_MS the box is read again.
 */
async function probe(guest, { box, away, at, words, desk }) {
  const base = await pixelHashRegion(guest, box);
  const before = await readWords(guest, words);
  const small = nudge(at, desk);
  let shown = null, tries = 0;
  while (tries < TRIES && (shown === null || !moved(before, shown, words))) {
    await guest.move(await guest.pointAt(at.x, at.y));
    await sleep(400);
    await guest.move(await guest.pointAt(small.x, small.y));
    await sleep(1200);
    shown = await readWords(guest, words);
    tries++;
  }
  const shownPicture = await pixelHashRegion(guest, box);
  await leave(guest, at, away);
  await sleep(REST_MS);
  const restored = (await pixelHashRegion(guest, box)) === base;
  return { base, before, shown, tries, shownPicture, restored };
}

export default defineScenario({
  id: 'topbar/hint-calibrated-probe',
  covers: [],
  displays: ['4k-dpr1'],
  // the run before the edge clamp took 2004292 ms (about 33 min) for 47 blocks; it starts only with that much left in its row (a 35 min shard budget is not enough once it has begun)
  needsMs: 2040000,
  async run({ guest }) {
    const t = await windowTable(guest);
    const bar = findPart(t, partOf('tquickcontrolbar'));
    const barRect = bar ? absoluteRect(t, bar.lid) : null;
    const { hit, rect } = await valuePanel(guest, PART);
    const engineState = (await guest.state())?.state ?? null;
    if (!barRect || !rect) return { ok: false, engineState, notes: ['calibration: no top bar or no Song Position panel #9 rectangle in the window table'], results: [] };
    const s = rect.h / REFERENCE_H;
    const box = { x: Math.round(barRect.x + HINT_BOX.dx * s), y: Math.round(barRect.y + HINT_BOX.dy * s), w: Math.round(HINT_BOX.w * s), h: Math.round(HINT_BOX.h * s) };
    const d = await guest.desk();
    const away = { x: Math.floor(d.gw * 0.5), y: Math.floor(d.gh * 0.92) };
    const calAt = { x: Math.floor(rect.x + rect.w / 2), y: Math.floor(rect.y + rect.h / 2) };
    await guest.move(await guest.pointAt(away.x, away.y));
    await sleep(REST_MS);

    const cal = await probe(guest, { box, away, at: calAt, words: [HINT], desk: d });
    const shownHint = cal.shown[HINT];
    const textInMemory = shownHint.holding > 0;
    const valueChanged = shownHint.places !== cal.before[HINT].places;
    const pictureChanged = cal.shownPicture !== cal.base;
    const calibrated = textInMemory && valueChanged && pictureChanged;
    const calibration = { probe: 'topbar/hint-calibrated-probe', part: 'calibration', hint: HINT, lid: hit.lid, rect, at: calAt, box, calibrated, textInMemory, valueChanged, pictureChanged, restored: cal.restored, before: cal.before[HINT], shown: shownHint };

    const pic = await picture(guest);
    const blocks = BANDS.flatMap((band) => rowBlocks(pic, band).blocks.map((b) => ({ ...b, cx: Math.floor((b.x0 + b.x1) / 2), cy: Math.floor((b.y0 + b.y1) / 2) })));
    const results = [calibration];
    for (const [i, b] of blocks.entries()) {
      const r = await probe(guest, { box, away, at: { x: b.cx, y: b.cy }, words: WORDS, desk: d });
      results.push({
        probe: 'topbar/hint-calibrated-probe', block: i + 1, band: b.band, x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, cx: b.cx, cy: b.cy,
        tries: r.tries, appeared: WORDS.filter((w) => r.shown[w].holding > r.before[w].holding), boxChanged: r.shownPicture !== r.base, restored: r.restored,
        words: Object.fromEntries(WORDS.map((w) => [w, { before: r.before[w], shown: r.shown[w] }])),
      });
    }

    const blockRows = results.slice(1);
    const notes = [
      `calibration ${calibrated ? 'holds' : 'does not hold'}: hint ${JSON.stringify(HINT)} (Song Position part: window table panel #9 lid ${hit.lid} at ${rect.x},${rect.y} ${rect.w}x${rect.h}): in memory while shown ${textInMemory} (${shownHint.holding} runs); places before ${cal.before[HINT].places}, shown ${shownHint.places}; box picture changed ${pictureChanged}; back after leaving ${cal.restored}`,
      `picture ${pic.w}x${pic.h}; blocks ${blocks.length} (${BANDS.map(([band]) => `${band} ${blocks.filter((b) => b.band === band).length}`).join(', ')})`,
      ...WORDS.map((w) => {
        const hits = blockRows.filter((r) => r.appeared.includes(w)).map((r) => `#${r.block}`);
        return `${w}: appeared in ${hits.length} blocks${hits.length ? ` (${hits.join(', ')})` : ''}`;
      }),
      `the hint box's picture changed in ${blockRows.filter((r) => r.boxChanged).length} of ${blocks.length} blocks`,
      calibrated
        ? 'ok: the calibration holds (the hint text is in memory, its places change and its box changes)'
        : 'ok false: the calibration does not hold (the hint text, its places or its box change is missing); the blocks above are not evidence either way',
    ];
    return { ok: calibrated, engineState: (await guest.state())?.state ?? engineState, notes, results };
  },
});
