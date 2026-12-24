// topbar/rclick-chain-probe (Issue #2886; the TWPControl parts were added by Issue #3118): where the chain of a right click stops, at seven top-bar parts on the 4k-dpr1 and 4k-dpr2 displays: the control tquickedittoolbarpanel (#1), the three parts
// that show no menu (Issue #2862): tnewmenu, tquickedittoolbarpanel-4 and tquickedittoolbarpanel-10, and the three TWPControl parts: twpcontrol, twpcontrol-2 and twpcontrol-3. Each part is probed as topbar/rclick-centre-probe does: its centre is right clicked,
// 1200 ms are waited, and the new windows are closed. The window-API trace is on from before the right click (off again at the end). The engine log's increment from its length before
// the right click is counted: the input lines (input: WM_CONTEXTMENU, target and child), the wndproc: lines of WM_RBUTTONUP and WM_CONTEXTMENU by phase (in; out, which carries ret),
// the menu-api lines (TrackPopupMenu, CreatePopupMenu and the getters GetMenuItemCount, GetSubMenu, GetMenuState, GetMenuItemInfoW, GetMenuItemID, GetMenuStringW) and the window-api
// CreateWindow lines. results keep the wndproc: lines (60 at most, 180 characters each, all of them for tnewmenu), in order, and the menu-api lines (180 characters each) with the
// number of wndproc: lines before each (after). The getters' lines carry no ret (lift/runtime/ss_crash1_menu.c writes their arguments only).
// At the log's limit (ENGINE_LOG_LIMIT lines) the increment is read from the last 20000 lines, as traceSince does, so it can then hold lines of the earlier parts too.
// A probe: it covers no feature. ok needs the seven parts found with an area and the engine engine-idle; a menu does not change ok.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';

const PARTS = ['tquickedittoolbarpanel', 'tnewmenu', 'tquickedittoolbarpanel-4', 'tquickedittoolbarpanel-10', 'twpcontrol', 'twpcontrol-2', 'twpcontrol-3'];
const WAIT_MS = 1200;
const ENGINE_LOG_LIMIT = 50000;
const TAIL_LINES = -20000;
const WNDPROC_MAX = 60;
/** the parts whose wndproc: lines are all kept (not cut at WNDPROC_MAX): the ret of TNewMenu's WM_CONTEXTMENU out lines past the 60th line was not visible (Issue #2986) */
const WNDPROC_ALL = ['tnewmenu'];
const LINE_CHARS = 180;
/** the engine's trace lines (its stderr, kept with the `[err] ` prefix): the input lines, the wndproc: lines, the menu-api lines (TrackPopupMenu, CreatePopupMenu and the getters) and the window-api CreateWindow lines */
const TRACE = /^(?:\[err\] )?(input: WM_CONTEXTMENU |wndproc: |menu-api: (?:TrackPopupMenu|CreatePopupMenu|GetMenuItemCount|GetSubMenu|GetMenuState|GetMenuItemInfoW|GetMenuItemID|GetMenuStringW)|window-api: CreateWindow)/;
/** the menu-api getters (lift/runtime/ss_crash1_menu.c): their lines carry the arguments only, so their return values are not in the trace */
const MENU_GET = /^menu-api: (?:GetMenuItemCount|GetSubMenu|GetMenuState|GetMenuItemInfoW|GetMenuItemID|GetMenuStringW) /;

const short = (l) => String(l).slice(0, LINE_CHARS);

/** the engine log's length and count (every line received) before the right click */
const mark = (guest) => guest.ev('({ length: window.__app.engineLog().length, total: window.__app.engineCount() })');

/** the engine log's length and count now, and its trace lines from the mark: from the last 20000 lines when the log is at its limit (then, too, the lines of earlier parts can be in them) */
async function increment(guest, from) {
  const read = `(() => { const log = window.__app.engineLog(); const limited = ${from.length} >= ${ENGINE_LOG_LIMIT} || log.length >= ${ENGINE_LOG_LIMIT}; const start = limited ? ${TAIL_LINES} : ${from.length}; return { length: log.length, total: window.__app.engineCount(), limited, lines: log.slice(start).filter((l) => ${TRACE}.test(String(l))) }; })()`;
  const r = await guest.ev(read);
  return { length: Number(r.length), received: Number(r.total) - from.total, limited: r.limited === true, lines: r.lines.map((l) => String(l).replace(/^\[err\] /, '')) };
}

/** the counts of the increment's lines: the input lines, the wndproc: lines of WM_RBUTTONUP and WM_CONTEXTMENU by phase, the menu-api and the CreateWindow lines */
function tally(lines) {
  const wnd = lines.filter((l) => l.startsWith('wndproc: '));
  const phase = (msg, p) => wnd.filter((l) => l.startsWith(`wndproc: ${p} `) && l.includes(` ${msg} wp=`)).length;
  return {
    input: lines.filter((l) => l.startsWith('input: WM_CONTEXTMENU ')).length,
    rbuttonupIn: phase('WM_RBUTTONUP', 'in'),
    rbuttonupOut: phase('WM_RBUTTONUP', 'out'),
    contextmenuIn: phase('WM_CONTEXTMENU', 'in'),
    contextmenuOut: phase('WM_CONTEXTMENU', 'out'),
    trackPopupMenu: lines.filter((l) => l.startsWith('menu-api: TrackPopupMenu')).length,
    createPopupMenu: lines.filter((l) => l.startsWith('menu-api: CreatePopupMenu')).length,
    menuGet: lines.filter((l) => MENU_GET.test(l)).length,
    createWindow: lines.filter((l) => l.startsWith('window-api: CreateWindow')).length,
  };
}

/** the menu-api lines of the increment in order, each with the number of wndproc: lines before it (after): the place among the wndproc: lines */
function menuApiRows(lines) {
  const rows = [];
  let after = 0;
  for (const l of lines) {
    if (l.startsWith('wndproc: ')) after += 1;
    else if (l.startsWith('menu-api: ')) rows.push({ after, line: short(l) });
  }
  return rows;
}

/** one part: its place, the right click at its centre with the trace on, the counts of the increment, and the new windows (closed after the record) */
async function probe(guest, slug) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  const dpr = await guest.ev('window.devicePixelRatio');
  const label = `${slug} (${spec.cls} #${spec.n})`;
  if (rect === null || rect.w < 1 || rect.h < 1) {
    return { found: false, note: `${label}: no shown ${spec.cls} #${spec.n} with an area in the window table; no right click`, row: { part: slug, found: false, lid: hit ? hit.lid : null, rect, dpr } };
  }
  const centre = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  const base = await openLids(guest);
  await guest.ev('window.__app.windowApiTrace(true)');
  const from = await mark(guest);
  await guest.rightClick(centre.x, centre.y);
  await sleep(WAIT_MS);
  const inc = await increment(guest, from);
  const counts = tally(inc.lines);
  const fresh = await newWindows(guest, base);
  const left = await closeNew(guest, base);
  const wnd = inc.lines.filter((l) => l.startsWith('wndproc: '));
  const note = `${label}: input WM_CONTEXTMENU ${counts.input}; WM_RBUTTONUP in ${counts.rbuttonupIn} out ${counts.rbuttonupOut}; WM_CONTEXTMENU in ${counts.contextmenuIn} out ${counts.contextmenuOut}; TrackPopupMenu ${counts.trackPopupMenu}; CreatePopupMenu ${counts.createPopupMenu}; menu-api getters ${counts.menuGet}; CreateWindow ${counts.createWindow}; new TQuickPopupMenuWindow ${fresh.pops.length}; lines received ${inc.received}${inc.limited ? '; engine log at its limit (last 20000 lines)' : ''}`;
  const row = {
    part: slug, found: true, lid: hit.lid, cls: spec.cls, n: spec.n, rect, centre, dpr,
    counts, popups: fresh.pops.length, others: fresh.others.map((w) => w.cls), leftOpen: left.length,
    log: { from: from.length, to: inc.length, received: inc.received, limited: inc.limited, lines: inc.lines.length },
    contextMenu: inc.lines.filter((l) => l.startsWith('input: WM_CONTEXTMENU ')).map(short),
    wndproc: (WNDPROC_ALL.includes(slug) ? wnd : wnd.slice(0, WNDPROC_MAX)).map(short),
    menuApi: menuApiRows(inc.lines),
  };
  return { found: true, note, row };
}

export default defineScenario({
  id: 'topbar/rclick-chain-probe',
  covers: [],
  displays: ['4k-dpr1', '4k-dpr2'],
  async run({ guest }) {
    const parts = [];
    try {
      for (const slug of PARTS) parts.push(await probe(guest, slug));
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
    }
    const engineState = (await guest.state())?.state ?? null;
    return { ok: parts.every((p) => p.found) && engineState === 'engine-idle', engineState, notes: parts.map((p) => p.note), results: parts.map((p) => p.row) };
  },
});
