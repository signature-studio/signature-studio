// topbar/command-menu-probe (Issue #3182): the drop-down of the first block wider than 80 px in the top bar's upper row (4k-dpr1: x 4-296), and the effect of a left click at each of its 12 bands.
// The block is listed from the picture (rowBlocks of _view-button.mjs, y 0-41). Its centre is left-clicked once; the drop-down it opens (a new TQuickPopupMenuWindow, found by newWindows) is read from the window table with its rectangle. No coordinate is fixed.
// The drop-down's height is cut into 12 equal bands; the centre x of each band's middle is left-clicked in turn, and the drop-down is opened again before each point. After a point the record holds the windows that opened (class, title, rectangle),
// the changed pixels in the drop-down's rectangle and in the whole picture, whether the drop-down is still shown, and the engine's state. The windows the point opened, and the drop-down, are closed with closeNew.
// An engine that stops (isEngineStopped) ends the probe at that point; the points after it are not recorded. A probe: it covers no feature and has no expectFail. Nothing is named from the picture (no OCR); the names are for #3163 to decide from the record.
// ok needs the drop-down opened at least once, with a record kept.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, windowTable } from '../../lib/common.mjs';
import { rest } from '../../lib/audio.mjs';
import { isEngineStopped, sleep } from '../../lib/flow.mjs';
import { changedCount } from '../../lib/picture.mjs';
import { rowBlocks } from './_view-button.mjs';

const ID = 'topbar/command-menu-probe';
const UPPER_ROW = ['upper', 0, 41];
const WIDE = 80;
const BANDS = 12;
const SETTLE_MS = 1200;

const topRect = (w) => ({ x: w.x, y: w.y, w: w.w, h: w.h });
/** the windows the table shows (the top-level ones and the visible children) with their class, title (or text) and rectangle (guest px) */
const listed = (t) => [
  ...t.top.map((w) => ({ lid: w.lid, cls: w.cls, title: w.title ?? '', rect: topRect(w) })),
  ...t.children.filter((c) => c.vis).map((c) => ({ lid: c.lid, cls: c.cls, title: c.text ?? '', rect: absoluteRect(t, c.lid) })),
];
/** the windows of `after` that are not in `before` (by lid) */
const fresh = (before, after) => {
  const seen = new Set(before.map((w) => w.lid));
  return after.filter((w) => !seen.has(w.lid));
};
const engineOf = async (guest) => (await guest.state())?.state ?? null;

/** the drop-down that a press opened since the baseline: the newest popup that is new, with its lid and rectangle (read from the window table); null when none opened */
async function dropOpened(guest, base) {
  const { pops } = await newWindows(guest, base);
  if (pops.length === 0) return null;
  const pop = pops.at(-1);
  const w = (await windowTable(guest)).top.find((x) => x.lid === pop.lid);
  return w ? { lid: w.lid, rect: topRect(w), popups: pops.length } : null;
}

const line = (r) => {
  const opened = r.opened.map((w) => `${w.cls} "${w.title}" ${w.rect ? `${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}` : 'no rect'}`);
  const popups = r.dropPopups > 1 ? `, ${r.dropPopups} popups new (the newest is used)` : '';
  return `point ${r.point}/${BANDS} at ${r.centre.x},${r.centre.y} (drop-down lid ${r.dropLid} at ${r.dropRect.x},${r.dropRect.y} ${r.dropRect.w}x${r.dropRect.h}${popups}): new windows ${opened.join('; ') || 'none'}; drop-down still shown ${r.dropStill}; changed pixels in the drop-down ${r.changedInDrop} (in the picture ${r.changedPixels}); engine ${r.engine}; closed ${r.closed}`;
};

export default defineScenario({
  id: ID,
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const first = await picture(guest);
    const row = rowBlocks(first, UPPER_ROW);
    const index = row.blocks.findIndex((b) => b.x1 - b.x0 > WIDE);
    const block = index < 0 ? null : row.blocks[index];
    const bg = row.background === null ? 'undetermined' : `#${row.background.toString(16).padStart(6, '0')}`;
    const notes = [`picture ${first.w}x${first.h}; upper row y 0-41, background ${bg}; blocks ${row.blocks.length}`];
    const results = [];
    if (block === null) {
      notes.push(`ok false: no block wider than ${WIDE} px in the upper row, so no drop-down is opened`);
      return { ok: false, engineState: await engineOf(guest), notes, results };
    }
    const c = { x: Math.floor((block.x0 + block.x1) / 2), y: Math.floor((block.y0 + block.y1) / 2) };
    notes.push(`block #${index + 1} (x ${block.x0}-${block.x1 - 1}, width ${block.x1 - block.x0}): centre ${c.x},${c.y}`);

    let stoppedAt = null;
    for (let i = 0; i < BANDS; i++) {
      const base = await openLids(guest);
      await rest(guest);
      await guest.click(c.x, c.y);
      await sleep(SETTLE_MS);
      const drop = await dropOpened(guest, base);
      if (drop === null) {
        results.push({ probe: ID, point: i + 1, drop: false, centre: c, engine: await engineOf(guest) });
        break;
      }
      const at = { x: drop.rect.x + Math.floor(drop.rect.w / 2), y: drop.rect.y + Math.floor(((i + 0.5) * drop.rect.h) / BANDS) };
      const before = await picture(guest);
      const shownBefore = listed(await windowTable(guest));
      await guest.click(at.x, at.y);
      await sleep(SETTLE_MS);
      const after = await picture(guest);
      const tableAfter = listed(await windowTable(guest));
      const st = await guest.state();
      const stopped = isEngineStopped(st);
      const left = stopped ? null : await closeNew(guest, base);
      results.push({
        probe: ID, point: i + 1, drop: true, dropLid: drop.lid, dropRect: drop.rect, dropPopups: drop.popups, centre: at,
        opened: fresh(shownBefore, tableAfter), dropStill: tableAfter.some((w) => w.lid === drop.lid),
        changedInDrop: changedCount(before, after, drop.rect), changedPixels: changedCount(before, after, { x: 0, y: 0, w: after.w, h: after.h }),
        engine: st?.state ?? null, closed: left === null ? 'not closed (engine stopped)' : left.length === 0 ? 'yes' : `${left.length} still open`,
      });
      if (stopped) {
        stoppedAt = i + 1;
        break;
      }
    }

    const engineState = await engineOf(guest);
    const pressed = results.filter((r) => r.drop);
    const reopen = results.find((r) => !r.drop) ?? null;
    for (const r of results) notes.push(r.drop ? line(r) : `point ${r.point}: the drop-down did not open again from the block (engine ${r.engine}); the points from here on are not pressed`);
    if (stoppedAt !== null) notes.push(`the engine is ${engineState} after point ${stoppedAt}: the ${BANDS - stoppedAt} points after it are not pressed`);
    else if (reopen !== null) notes.push(`pressed ${pressed.length} of ${BANDS} points before the drop-down did not open again`);
    else notes.push(`pressed ${pressed.length} of ${BANDS} points, one left click each; new windows in ${pressed.filter((r) => r.opened.length > 0).length} points`);
    notes.push(pressed.length > 0
      ? `ok: the drop-down opened and ${pressed.length} point(s) are recorded`
      : `ok false: the drop-down did not open from the block's centre ${c.x},${c.y} (engine ${engineState}), so no point is pressed`);
    return { ok: pressed.length > 0, engineState, notes, results };
  },
});
