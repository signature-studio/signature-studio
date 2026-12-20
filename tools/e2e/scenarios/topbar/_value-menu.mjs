// The top bar's value parts (Tempo, Song Position, Pattern Selector; Issue #1311): a right click on the part opens its drop-down (TQuickPopupMenuWindow) at the click point,
// and the item chosen in it changes the part's picture. The part is the n-th shown TQuickEditToolbarPanel of the window table (partOf, as the other top bar scenarios).
// Its rectangle is read from the table at run time; the click point is a fraction of that rectangle (`at`). The drop-down is drawn at the display's scale (its size grows with the DPR:
// 322 x 290 at DPR 1, about 611 x 588 at DPR 2), so the item is a fraction of the drop-down's rectangle (`item`: fx, fy), not a number of guest px.
// The verdict is the part's picture before and after the choice (the value's digits are not in the guest's memory, so no number is read: lib/topbar.mjs partOperation).
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, pixelHashRegion, windowTable } from '../../lib/common.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';
import { sleep } from '../../lib/flow.mjs';

const holds = (w, p, tol = 4) => p.x >= w.x - tol && p.y >= w.y - tol && p.x < w.x + w.w + tol && p.y < w.y + w.h + tol;

/** Resolve a value part just like the right-click scenarios: the ordinal and rectangle come from the live window table. */
export async function valuePanel(guest, slug) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  return { spec, hit, rect: rect?.w > 0 && rect.h > 0 ? rect : null };
}

/** one choice on a value part: the right click at `at`, the drop-down that holds the point, the item at its fraction `item` (fx, fy) of the drop-down. Returns { ok, engineState, notes, results } */
export async function valueMenuChoice(guest, slug, { at, item, label, region = (r) => r }) {
  const { spec, hit, rect: r } = await valuePanel(guest, slug);
  const engineState = (await guest.state())?.state ?? null;
  if (!r) {
    return { ok: false, engineState, notes: [`${label}: no ${spec.cls} #${spec.n} with an area in the window table`], results: [] };
  }
  const c = { x: r.x + at.fx * r.w, y: r.y + at.fy * r.h };
  const base = await openLids(guest);
  const crop = region(r);
  const before = await pixelHashRegion(guest, crop);
  await sleep(1000);
  const control = await pixelHashRegion(guest, crop);
  await guest.rightClick(c.x, c.y);
  await sleep(900);
  const { pops } = await newWindows(guest, base);
  const menu = pops.find((w) => holds(w, c)) ?? null;
  const pick = menu ? { x: menu.x + item.fx * menu.w, y: menu.y + item.fy * menu.h } : null;
  if (pick) {
    await guest.click(pick.x, pick.y);
    await sleep(1200);
  }
  const left = await closeNew(guest, base);
  await sleep(500);
  const after = await pixelHashRegion(guest, crop);
  const changed = after !== control;
  const ok = menu !== null && changed && left.length === 0;
  const row = {
    part: slug, cls: spec.cls, n: spec.n, lid: hit.lid, rect: r, click: { x: c.x, y: c.y }, before, control, after, changed,
    menu: menu ? { x: menu.x, y: menu.y, w: menu.w, h: menu.h } : null, item: pick,
  };
  const note = `${label}: ${ok ? 'effect' : 'no effect'} (drop-down ${menu ? `${menu.w}x${menu.h} at ${menu.x},${menu.y}` : 'none at the point'}; picture ${changed ? 'changed' : 'unchanged'}; still open ${left.length})`;
  return { ok, engineState: (await guest.state())?.state ?? engineState, notes: [note], results: [row] };
}
