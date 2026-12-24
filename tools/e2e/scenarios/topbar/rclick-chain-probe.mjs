// topbar/rclick-chain-probe (Issue #2886; the TWPControl parts were added by Issue #3118): where the chain of a right click stops, at seven top-bar parts on the 4k-dpr1 and 4k-dpr2 displays: the control tquickedittoolbarpanel (#1), the three parts
// that show no menu (Issue #2862): tnewmenu, tquickedittoolbarpanel-4 and tquickedittoolbarpanel-10, and the three TWPControl parts: twpcontrol, twpcontrol-2 and twpcontrol-3. Each part is probed as topbar/rclick-centre-probe does: its centre is right clicked,
// 1200 ms are waited, and the new windows are closed. The window-API trace is on from before the right click (off again at the end). The engine log's increment from its length before
// the right click is counted: the input lines (input: WM_CONTEXTMENU, target and child), the wndproc: lines of WM_RBUTTONUP and WM_CONTEXTMENU by phase (in; out, which carries ret; def),
// the menu-api lines (TrackPopupMenu, CreatePopupMenu) and the window-api CreateWindow lines. results keep every wndproc: line of the increment, whole and in order (no cap, no cut).
// chain (Issue #3086): the WM_CONTEXTMENU lines of the part's own window (its lid). Each wndproc: def line (the default processing entered) is kept with the line after it (an input line there is a forward
// to the parent) and the parent: the trace's parent handle mapped to a lid (parent 0 is none) and the part's parent lid by the window table. The out lines are kept with ret and the wndproc: line before each.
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
/** the engine's trace lines (its stderr, kept with the `[err] ` prefix): the input lines, the wndproc: lines, the menu-api lines and the window-api CreateWindow lines */
const TRACE = /^(?:\[err\] )?(input: WM_CONTEXTMENU |wndproc: |menu-api: (?:TrackPopupMenu|CreatePopupMenu)|window-api: CreateWindow)/;
/** a wndproc: line: its phase (in, out, def), its window's handle and lid, and the handle of its parent ("0" when there is none) */
const WND = /^wndproc: (in|out|def) (\S+) (0x[0-9a-f]+) lid=(\d+) cls="[^"]*" style=\S+ ex=\S+ parent=(\S+) /;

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
    contextmenuDef: phase('WM_CONTEXTMENU', 'def'),
    contextmenuOut: phase('WM_CONTEXTMENU', 'out'),
    trackPopupMenu: lines.filter((l) => l.startsWith('menu-api: TrackPopupMenu')).length,
    createPopupMenu: lines.filter((l) => l.startsWith('menu-api: CreatePopupMenu')).length,
    createWindow: lines.filter((l) => l.startsWith('window-api: CreateWindow')).length,
  };
}

const parseWnd = (line) => {
  const m = WND.exec(line);
  return m ? { phase: m[1], h: m[3], lid: Number(m[4]), parent: m[5], line } : null;
};

/** the WM_CONTEXTMENU chain of one part (Issue #3086): the lines of the part's own window; each def line (the default processing entered) with the line after it and its parent; each out line
 *  with its ret and the wndproc: line before it; the part's parent by the trace (its handle as a lid) and by the window table (part.parent) */
function chainOf(lines, part, table) {
  const parsed = lines.map(parseWnd);
  const lidOfHandle = new Map();
  const handleOfLid = new Map();
  for (const p of parsed) {
    if (p) {
      lidOfHandle.set(p.h, p.lid);
      handleOfLid.set(p.lid, p.h);
    }
  }
  const parentLid = (h) => (h === '0' ? null : (lidOfHandle.get(h) ?? null));
  const own = parsed.flatMap((p, i) => (p && p.lid === part.lid && p.line.includes(' WM_CONTEXTMENU wp=') ? [i] : []));
  const at = (phase) => own.filter((i) => parsed[i].phase === phase);
  const previousWnd = (i) => {
    for (let j = i - 1; j >= 0; j--) if (parsed[j]) return parsed[j].line;
    return null;
  };
  const defs = at('def').map((i) => ({
    line: parsed[i].line,
    next: lines[i + 1] ?? null,
    forwarded: lines[i + 1]?.startsWith('input: WM_CONTEXTMENU ') === true,
    parentHandle: parsed[i].parent,
    parentLid: parentLid(parsed[i].parent),
  }));
  const outs = at('out').map((i) => ({ line: parsed[i].line, ret: /ret=(\S+)$/.exec(parsed[i].line)?.[1] ?? null, before: previousWnd(i) }));
  const traceParent = own.length ? parsed[own[0]].parent : null;
  const traceLid = traceParent === null ? null : parentLid(traceParent);
  const tableCls = table.children.find((c) => c.lid === part.parent)?.cls ?? table.top.find((w) => w.lid === part.parent)?.cls ?? null;
  return {
    partLid: part.lid,
    in: at('in').length,
    defEntered: defs.length > 0,
    defs,
    outs,
    parent: {
      table: { lid: part.parent, cls: tableCls, handle: handleOfLid.get(part.parent) ?? null },
      trace: { handle: traceParent, lid: traceLid },
      agree: traceParent === null ? null : traceParent === '0' ? false : traceLid === part.parent,
    },
  };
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
  const chain = chainOf(inc.lines, hit, t);
  const fresh = await newWindows(guest, base);
  const left = await closeNew(guest, base);
  const note = `${label}: input WM_CONTEXTMENU ${counts.input}; WM_RBUTTONUP in ${counts.rbuttonupIn} out ${counts.rbuttonupOut}; WM_CONTEXTMENU in ${counts.contextmenuIn} def ${counts.contextmenuDef} out ${counts.contextmenuOut}; own lid ${hit.lid}: def ${chain.defs.length} (an input line right after: ${chain.defs.filter((d) => d.forwarded).length}), out ${chain.outs.length}, parent by trace ${chain.parent.trace.handle} (lid ${chain.parent.trace.lid}), by table lid ${chain.parent.table.lid}; TrackPopupMenu ${counts.trackPopupMenu}; CreatePopupMenu ${counts.createPopupMenu}; CreateWindow ${counts.createWindow}; new TQuickPopupMenuWindow ${fresh.pops.length}; lines received ${inc.received}${inc.limited ? '; engine log at its limit (last 20000 lines)' : ''}`;
  const row = {
    part: slug, found: true, lid: hit.lid, cls: spec.cls, n: spec.n, rect, centre, dpr,
    counts, popups: fresh.pops.length, others: fresh.others.map((w) => w.cls), leftOpen: left.length,
    log: { from: from.length, to: inc.length, received: inc.received, limited: inc.limited, lines: inc.lines.length },
    contextMenu: inc.lines.filter((l) => l.startsWith('input: WM_CONTEXTMENU ')),
    chain,
    wndproc: inc.lines.filter((l) => l.startsWith('wndproc: ')),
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
