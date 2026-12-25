// topbar/command-render-probe (Issue #3259, the premise of #3238): where the Render command is in the drop-down of the first block wider than 80 px in the top bar's upper row (4k-dpr1: x 4-296). A left click at every 10 px band of the drop-down.
// The block is listed from the picture (rowBlocks of _view-button.mjs, y 0-41), as topbar/command-menu-probe does. Its centre is left-clicked and the drop-down it opens (a new TQuickPopupMenuWindow, found by newWindows) is read from the window table with its rectangle; no coordinate is fixed.
// The drop-down's height is cut into bands of 10 px, and the probe takes one point per band; the count follows the tallest height seen, so a drop-down that grows is covered. Before each point the drop-down is opened again (the first open only measures the height, and is closed). The middle of a band is left-clicked, the picture is read after 1.2 s, and the record holds the windows that opened (class, title, rectangle),
// whether a TWAVRenderForm opened (a Render candidate), the changed pixels in the drop-down's rectangle and in the whole picture, whether the drop-down is still shown, and the engine's state. The windows a point opened, and the drop-down, are closed with closeNew.
// A point is recorded without a press when the drop-down does not open again from the block, or when its band lies below the drop-down as it opens now (its height can change); the windows the press opened are closed and the probe goes on. Only an engine that stops (isEngineStopped) ends the probe, at that point, and the stop is recorded.
// A probe: it covers no feature and has no expectFail. A point where no TWAVRenderForm opened is a result, not a failure: the record then says it was not found. Other new windows are recorded and not named.
// ok needs the drop-down opened at least once, with a point pressed.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, windowTable } from '../../lib/common.mjs';
import { rest } from '../../lib/audio.mjs';
import { isEngineStopped, sleep } from '../../lib/flow.mjs';
import { changedCount } from '../../lib/picture.mjs';
import { rowBlocks } from './_view-button.mjs';

const ID = 'topbar/command-render-probe';
const UPPER_ROW = ['upper', 0, 41];
const WIDE = 80;
const BAND_PX = 10;
const RENDER = 'TWAVRenderForm';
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

/** the middle of band i (BAND_PX px from the drop-down's top) in a drop-down h px high (the last band may be shorter); null when the band starts at or below h */
const bandMiddle = (i, h) => {
  const top = i * BAND_PX;
  return top < h ? Math.floor((top + Math.min(top + BAND_PX, h)) / 2) : null;
};

/** a left click at the block's centre, after a rest: `base` is the baseline the windows are new against, `drop` the drop-down it opened (null when none) */
async function pressBlock(guest, c) {
  const base = await openLids(guest);
  await rest(guest);
  await guest.click(c.x, c.y);
  await sleep(SETTLE_MS);
  return { base, drop: await dropOpened(guest, base) };
}

/** `left` is what closeNew left open; null when the engine stopped and nothing was closed */
const closedOf = (left) => (left === null ? 'not closed (engine stopped)' : left.length === 0 ? 'yes' : `${left.length} still open`);
const describe = (w) => `${w.cls} "${w.title}" ${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}`;

const line = (r, of) => {
  const popups = r.dropPopups > 1 ? `, ${r.dropPopups} popups new (the newest is used)` : '';
  return `point ${r.point}/${of} at ${r.centre.x},${r.centre.y} (y ${r.offset} in the drop-down, lid ${r.dropLid} at ${r.dropRect.x},${r.dropRect.y} ${r.dropRect.w}x${r.dropRect.h}${popups}): new windows ${r.opened.map(describe).join('; ') || 'none'}; ${RENDER} ${r.render ? 'opened (a Render candidate)' : 'not opened'}; drop-down still shown ${r.dropStill}; changed pixels in the drop-down ${r.changedInDrop} (in the picture ${r.changedPixels}); engine ${r.engine}; closed ${r.closed}`;
};
const unpressed = (r, of) => `point ${r.point}/${of}: not pressed (${r.reason}); new windows since the block press ${r.opened.map(describe).join('; ') || 'none'}; engine ${r.engine}; closed ${r.closed}`;

export default defineScenario({
  id: ID,
  covers: [],
  displays: ['4k-dpr1'],
  needsMs: 1200000,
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

    const measured = await pressBlock(guest, c);
    if (measured.drop === null) {
      const st = await guest.state();
      const left = isEngineStopped(st) ? null : await closeNew(guest, measured.base);
      const engineState = st?.state ?? null;
      notes.push(`ok false: the drop-down did not open from the block's centre ${c.x},${c.y} (engine ${engineState}; closed ${closedOf(left)}), so no point is pressed`);
      return { ok: false, engineState, notes, results };
    }
    let tallest = measured.drop.rect.h;
    let bands = Math.ceil(tallest / BAND_PX);
    await closeNew(guest, measured.base);
    notes.push(`drop-down lid ${measured.drop.lid} at ${measured.drop.rect.x},${measured.drop.rect.y} ${measured.drop.rect.w}x${measured.drop.rect.h}: ${bands} bands of ${BAND_PX} px, one point each`);

    let stoppedAt = null;
    for (let i = 0; i < bands; i++) {
      const { base, drop } = await pressBlock(guest, c);
      if (drop !== null && drop.rect.h > tallest) {
        notes.push(`the drop-down grew from ${tallest} px to ${drop.rect.h} px before point ${i + 1}: the bands are now ${Math.ceil(drop.rect.h / BAND_PX)}`);
        tallest = drop.rect.h;
        bands = Math.ceil(tallest / BAND_PX);
      }
      const mid = drop === null ? null : bandMiddle(i, drop.rect.h);
      if (mid === null) {
        const n = await newWindows(guest, base);
        const opened = [...n.pops, ...n.others].map((w) => ({ cls: w.cls, title: w.title, rect: topRect(w) }));
        const st = await guest.state();
        const stopped = isEngineStopped(st);
        const left = stopped ? null : await closeNew(guest, base);
        const reason = drop === null ? 'the drop-down did not open again from the block' : `the band at ${i * BAND_PX} px lies below the drop-down, now ${drop.rect.h} px high`;
        results.push({ probe: ID, point: i + 1, pressed: false, reason, opened, engine: st?.state ?? null, closed: closedOf(left) });
        if (stopped) {
          stoppedAt = i + 1;
          break;
        }
        continue;
      }
      const at = { x: drop.rect.x + Math.floor(drop.rect.w / 2), y: drop.rect.y + mid };
      const before = await picture(guest);
      const shownBefore = listed(await windowTable(guest));
      await guest.click(at.x, at.y);
      await sleep(SETTLE_MS);
      const after = await picture(guest);
      const tableAfter = listed(await windowTable(guest));
      const st = await guest.state();
      const stopped = isEngineStopped(st);
      const left = stopped ? null : await closeNew(guest, base);
      const opened = fresh(shownBefore, tableAfter);
      results.push({
        probe: ID, point: i + 1, pressed: true, dropLid: drop.lid, dropRect: drop.rect, dropPopups: drop.popups, offset: mid, centre: at,
        opened, render: opened.some((w) => w.cls === RENDER), dropStill: tableAfter.some((w) => w.lid === drop.lid),
        changedInDrop: changedCount(before, after, drop.rect), changedPixels: changedCount(before, after, { x: 0, y: 0, w: after.w, h: after.h }),
        engine: st?.state ?? null, closed: closedOf(left),
      });
      if (stopped) {
        stoppedAt = i + 1;
        break;
      }
    }

    const engineState = await engineOf(guest);
    const pressed = results.filter((r) => r.pressed);
    const renders = pressed.filter((r) => r.render);
    for (const r of results) notes.push(r.pressed ? line(r, bands) : unpressed(r, bands));
    if (stoppedAt !== null) notes.push(`the engine is ${engineState} after point ${stoppedAt}: the ${bands - stoppedAt} points after it are not pressed`);
    else notes.push(`pressed ${pressed.length} of ${bands} points, one left click each; new windows in ${pressed.filter((r) => r.opened.length > 0).length} points`);
    notes.push(renders.length > 0
      ? `${RENDER} (a Render candidate) opened at ${renders.length} point(s): ${renders.map((r) => `point ${r.point} (${r.centre.x},${r.centre.y})`).join('; ')}`
      : `${RENDER} was not found: no pressed point (${pressed.length}) opened it`);
    notes.push(pressed.length > 0
      ? `ok: the drop-down opened and ${pressed.length} point(s) are recorded`
      : `ok false: no point was pressed (${results.length} recorded), so no point is read`);
    return { ok: pressed.length > 0, engineState, notes, results };
  },
});
