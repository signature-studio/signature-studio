// topbar/rclick-centre-probe (Issue #2779): a diagnosis of the right click at the centre of six top-bar parts on the 4k-dpr2 display (the retries of Issue #2776: the rclick-* scenarios of these parts show no menu at DPR 2).
// For each part, from the window table read before the press: the visible child windows that hold the centre (lid, cls, rect), the window on top there, and devicePixelRatio.
// Then a right click at the centre (guest.rightClick and the 1200 ms wait of lib/topbar.mjs partOperation): the new TQuickPopupMenuWindow windows, and whether one holds the centre
// (partOperation's test, with its 4 px margin). The new windows are closed (closeNew) before the next part.
// The window on top follows lib/input.mjs topmostAt: a top-level window other than the main form (the last listed), else the last visible child that holds the point in the table's order.
// A probe: it covers no feature. ok needs the six parts found with an area; a menu does not change ok.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { MAIN_FORM, closeNew, newWindows, openLids, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';

const PARTS = ['twpcontrol', 'twpcontrol-2', 'twpcontrol-3', 'tnewmenu', 'tquickedittoolbarpanel-4', 'tquickedittoolbarpanel-10'];
const WAIT_MS = 1200;
const MENU_MARGIN = 4;

/** whether the point is in the rectangle, the edges widened by the margin (0: the edges of lib/input.mjs holds) */
const within = (q, p, margin = 0) => q !== null && p.x >= q.x - margin && p.y >= q.y - margin && p.x < q.x + q.w + margin && p.y < q.y + q.h + margin;

/** the window on top at the point: a top-level window other than the main form (the last listed), else the last visible child that holds it, else the main form; null when none */
function topmostAt(t, p) {
  const tops = t.top.filter((w) => w.cls !== MAIN_FORM && within(w, p));
  if (tops.length > 0) return tops[tops.length - 1];
  let hit = null;
  for (const c of t.children) if (c.vis && within(absoluteRect(t, c.lid), p)) hit = c;
  return hit ?? t.top.find((w) => w.cls === MAIN_FORM && within(w, p)) ?? null;
}

/** one part: its place, the windows at its centre before the press, the right click there, and the new windows (closed after the record) */
async function probe(guest, slug) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  const dpr = await guest.ev('window.devicePixelRatio');
  const part = `${slug} (${spec.cls} #${spec.n})`;
  if (rect === null || rect.w < 1 || rect.h < 1) {
    return {
      found: false,
      note: `${part}: no shown ${spec.cls} #${spec.n} with an area in the window table; no right click`,
      row: { part: slug, lid: hit ? hit.lid : null, rect, centre: null, topmost: null, holders: [], dpr, pops: null, menuAtPoint: null, menus: [], others: [], leftOpen: null },
    };
  }
  const centre = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  const holders = t.children
    .filter((c) => c.vis)
    .map((c) => ({ lid: c.lid, cls: c.cls, rect: absoluteRect(t, c.lid) }))
    .filter((h) => within(h.rect, centre));
  const top = topmostAt(t, centre);
  const base = await openLids(guest);
  await guest.rightClick(centre.x, centre.y);
  await sleep(WAIT_MS);
  const fresh = await newWindows(guest, base);
  const menuAtPoint = fresh.pops.some((w) => within(w, centre, MENU_MARGIN));
  const left = await closeNew(guest, base);
  const menus = fresh.pops.map((w) => `${w.x},${w.y} ${w.w}x${w.h}`).join('; ');
  const note = `${part} lid ${hit.lid} at ${rect.x},${rect.y} ${rect.w}x${rect.h}, centre ${centre.x},${centre.y}, dpr ${dpr}; holders ${holders.map((h) => `lid ${h.lid} ${h.cls}`).join(', ') || 'none'}; topmost ${top ? `lid ${top.lid} ${top.cls}` : 'none'}; right click: pops ${fresh.pops.length}${menus ? ` (${menus})` : ''}, ${menuAtPoint ? 'a menu holds the centre' : 'no menu holds the centre'}; left open ${left.length}`;
  const row = {
    part: slug, lid: hit.lid, rect, centre, topmost: top ? { lid: top.lid, cls: top.cls } : null, holders, dpr,
    pops: fresh.pops.length, menuAtPoint, menus: fresh.pops.map((w) => ({ lid: w.lid, rect: { x: w.x, y: w.y, w: w.w, h: w.h } })),
    others: fresh.others.map((w) => w.cls), leftOpen: left.length,
  };
  return { found: true, note, row };
}

export default defineScenario({
  id: 'topbar/rclick-centre-probe',
  covers: [],
  displays: ['4k-dpr2'],
  async run({ guest }) {
    const parts = [];
    for (const slug of PARTS) parts.push(await probe(guest, slug));
    return { ok: parts.every((p) => p.found), engineState: (await guest.state())?.state ?? null, notes: parts.map((p) => p.note), results: parts.map((p) => p.row) };
  },
});
