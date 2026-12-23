// topbar/upper-row-press-probe (Issue #3001): lists the drawn parts of the top bar's upper row (y 0-41, the full width) from its picture, as topbar/view-locate-probe does (rowBlocks of
// _view-button.mjs), then left-clicks each part's centre once and records what the picture, the window table and the engine show after the click. The windows a click opened are
// closed with Escape (ESCAPES times at most, 500 ms apart), or by a second click on the same centre when they stay shown (as a View button's own window is closed). The lower row is
// not pressed here (#3000). x1 and y1 of a part are exclusive. A probe: it covers no feature and has no expectFail. ok needs at least one part listed in the upper row.
import { defineScenario } from '../../lib/scenario.mjs';
import { picture, windowTable } from '../../lib/common.mjs';
import { NEUTRAL, rest } from '../../lib/audio.mjs';
import { isEngineStopped, sleep } from '../../lib/flow.mjs';
import { changedCount } from '../../lib/picture.mjs';
import { rowBlocks } from './_view-button.mjs';

const UPPER_ROW = ['upper', 0, 41];
const SETTLE_MS = 500;
const ESCAPES = 2;

const hex = (v) => `#${v.toString(16).padStart(6, '0')}`;
/** the windows the table shows: the top-level ones and the visible children */
const shown = (t) => [...t.top, ...t.children.filter((c) => c.vis)];
/** the windows shown now that were not shown before the press (by lid) */
const fresh = (before, after) => {
  const seen = new Set(before.map((w) => w.lid));
  return after.filter((w) => !seen.has(w.lid));
};

/** Escape (ESCAPES times at most, each followed by SETTLE_MS), then a second left click on the same centre; returns how the windows were closed, or 'left open' */
async function closeOpened(guest, opened, centre) {
  const lids = new Set(opened.map((w) => w.lid));
  const stillShown = async () => shown(await windowTable(guest)).some((w) => lids.has(w.lid));
  for (let i = 0; i < ESCAPES; i++) {
    await guest.escape();
    await sleep(SETTLE_MS);
    if (!(await stillShown())) return 'escape';
  }
  await guest.click(centre.x, centre.y);
  await sleep(SETTLE_MS);
  return (await stillShown()) ? 'left open' : 'second click';
}

export default defineScenario({
  id: 'topbar/upper-row-press-probe',
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const first = await picture(guest);
    const row = rowBlocks(first, UPPER_ROW);
    const parts = row.blocks.map((b, i) => ({ ...b, part: i + 1, cx: Math.floor((b.x0 + b.x1) / 2), cy: Math.floor((b.y0 + b.y1) / 2) }));
    const results = [];
    let stoppedAt = null;
    for (const p of parts) {
      await rest(guest);
      const before = await picture(guest);
      const shownBefore = shown(await windowTable(guest));
      await guest.click(p.cx, p.cy);
      await guest.move(await guest.pointAt(NEUTRAL.x, NEUTRAL.y));
      await sleep(SETTLE_MS);
      const after = await picture(guest);
      const opened = fresh(shownBefore, shown(await windowTable(guest))).map((w) => ({ lid: w.lid, cls: w.cls, title: w.title ?? w.text ?? '' }));
      const st = await guest.state();
      const engine = st?.state ?? null;
      const stopped = isEngineStopped(st);
      let closed = 'not needed';
      if (stopped) closed = 'not closed (engine stopped)';
      else if (opened.length > 0) closed = await closeOpened(guest, opened, { x: p.cx, y: p.cy });
      results.push({
        probe: 'topbar/upper-row-press-probe', part: p.part, x0: p.x0, x1: p.x1, y0: p.y0, y1: p.y1, cx: p.cx, cy: p.cy,
        changed: changedCount(before, after, { x: 0, y: 0, w: after.w, h: after.h }) > 0,
        changedPixels: changedCount(before, after, { x: 0, y: 0, w: after.w, h: after.h }),
        changedInPart: changedCount(before, after, { x: p.x0, y: p.y0, w: p.x1 - p.x0, h: p.y1 - p.y0 }),
        opened, closed, engine,
      });
      if (stopped) { stoppedAt = p.part; break; }
    }
    const engineState = (await guest.state())?.state ?? null;
    const notes = [
      `picture ${first.w}x${first.h}; upper row y 0-41, background ${row.background === null ? 'undetermined' : `${hex(row.background)} (${(row.share * 100).toFixed(1)}% of the row)`}; frame rows left out of the column test: ${row.frames.length ? row.frames.join(', ') : 'none'}`,
      `parts ${parts.length}: ${parts.map((p) => `#${p.part} x ${p.x0}-${p.x1 - 1} centre ${p.cx},${p.cy}`).join('; ') || 'none'}`,
      ...results.map((r) => `#${r.part} (${r.cx},${r.cy}): picture ${r.changed ? `changed, ${r.changedPixels} pixels (${r.changedInPart} in the part's box)` : 'unchanged'}; opened ${r.opened.length ? r.opened.map((w) => `${w.cls} "${w.title}"`).join(', ') : 'none'}; closed ${r.closed}; engine ${r.engine}`),
      stoppedAt === null
        ? `pressed ${results.length} parts, one left click each; the picture changed in ${results.filter((r) => r.changed).length}, opened a window in ${results.filter((r) => r.opened.length > 0).length}`
        : `the engine is ${engineState} after part #${stoppedAt}: the ${parts.length - stoppedAt} parts after it are not pressed`,
      parts.length > 0
        ? `ok: ${parts.length} parts listed in the upper row`
        : 'ok false: no part in the upper row (a run of columns with a pixel of another colour than the background), so nothing is pressed',
    ];
    return { ok: parts.length > 0, engineState, notes, results };
  },
});
