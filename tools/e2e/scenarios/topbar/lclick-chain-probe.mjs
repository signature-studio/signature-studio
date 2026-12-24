// topbar/lclick-chain-probe (Issue #3149): where the chain of a left click stops, at three top-bar parts on the 4k-dpr1 and 4k-dpr2 displays: TQuickEditToolbarPanel #7, #8 and #12 (the parts of Issue #3111).
// Each part is probed as topbar/rclick-chain-probe does, with the left button: its centre is clicked with a real mouse (guest.click), 1200 ms are waited, and the new windows are closed.
// The window table is read again just before the click (the baseline of the new windows). The window-API trace is on from before the click (off again at the end).
// The chain's stages: the input (no line: lift/runtime writes an input line for the right button only, ss_input.c note_rbutton, so the left button's input is not counted), the wndproc: in and out
// lines of WM_LBUTTONDOWN and WM_LBUTTONUP (out carries ret; the lid tells whether the part's own window procedure got the message), the window-api CreateWindow lines, and the new windows.
// results keep the wndproc: lines of the left button (60 at most, whole lines) and the CreateWindow lines (180 characters each). At the log's limit (ENGINE_LOG_LIMIT lines) the increment is read from the last 20000 lines, as rclick-chain-probe does.
// A probe: it covers no feature and judges no effect. ok needs the three parts found with an area and the engine engine-idle; the new windows do not change ok.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';

const PARTS = ['tquickedittoolbarpanel-7', 'tquickedittoolbarpanel-8', 'tquickedittoolbarpanel-12'];
const WAIT_MS = 1200;
const ENGINE_LOG_LIMIT = 50000;
const TAIL_LINES = -20000;
const WNDPROC_MAX = 60;
const LINE_CHARS = 180;
/** the engine's trace lines (its stderr, kept with the `[err] ` prefix): the wndproc: lines of WM_LBUTTONDOWN and WM_LBUTTONUP (in and out) and the window-api CreateWindow lines */
const TRACE = /^(?:\[err\] )?(?:wndproc: (?:in|out) .* WM_LBUTTON(?:DOWN|UP) wp=|window-api: CreateWindow)/;
/** one wndproc: line of a left button message (lift/runtime/ss_win.c, ss_win_trace_wndproc): its phase, its window's lid, its message, and its ret (out lines only) */
const LBUTTON = /^wndproc: (in|out) .* lid=(\d+) .* (WM_LBUTTON(?:DOWN|UP)) wp=\S+ lp=\S+(?: ret=(\S+))?$/;

const short = (l) => String(l).slice(0, LINE_CHARS);

/** the engine log's length and count (every line received) before the left click */
const mark = (guest) => guest.ev('({ length: window.__app.engineLog().length, total: window.__app.engineCount() })');

/** the engine log's length and count now, and its trace lines from the mark: from the last 20000 lines when the log is at its limit (then, too, the lines of earlier parts can be in them) */
async function increment(guest, from) {
  const read = `(() => { const log = window.__app.engineLog(); const limited = ${from.length} >= ${ENGINE_LOG_LIMIT} || log.length >= ${ENGINE_LOG_LIMIT}; const start = limited ? ${TAIL_LINES} : ${from.length}; return { length: log.length, total: window.__app.engineCount(), limited, lines: log.slice(start).filter((l) => ${TRACE}.test(String(l))) }; })()`;
  const r = await guest.ev(read);
  return { length: Number(r.length), received: Number(r.total) - from.total, limited: r.limited === true, lines: r.lines.map((l) => String(l).replace(/^\[err\] /, '')) };
}

/** one wndproc: line of a left button message, parsed (null for any other line) */
function lbutton(line) {
  const m = LBUTTON.exec(line);
  return m === null ? null : { phase: m[1], lid: Number(m[2]), msg: m[3], ret: m[4] ?? null };
}

/** the counts of the increment's lines: WM_LBUTTONDOWN and WM_LBUTTONUP by phase, in all and in the part's own window (its lid), and the CreateWindow lines */
function tally(lines, lid) {
  const rows = lines.map(lbutton).filter((r) => r !== null);
  const stage = (msg) => {
    const count = (phase, own) => rows.filter((r) => r.msg === msg && r.phase === phase && (!own || r.lid === lid)).length;
    return { in: count('in', false), out: count('out', false), partIn: count('in', true), partOut: count('out', true) };
  };
  return {
    input: null,
    down: stage('WM_LBUTTONDOWN'),
    up: stage('WM_LBUTTONUP'),
    createWindow: lines.filter((l) => l.startsWith('window-api: CreateWindow')).length,
  };
}

/** one part: its place, the left click at its centre with the trace on, the counts of the increment, and the new windows (closed after the record) */
async function probe(guest, slug) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  const dpr = await guest.ev('window.devicePixelRatio');
  const label = `${slug} (${spec.cls} #${spec.n})`;
  if (rect === null || rect.w < 1 || rect.h < 1) {
    return { found: false, note: `${label}: no shown ${spec.cls} #${spec.n} with an area in the window table; no left click`, row: { part: slug, found: false, lid: hit ? hit.lid : null, rect, dpr } };
  }
  const centre = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  const base = await openLids(guest);
  await guest.ev('window.__app.windowApiTrace(true)');
  const from = await mark(guest);
  await guest.click(centre.x, centre.y);
  await sleep(WAIT_MS);
  const inc = await increment(guest, from);
  const counts = tally(inc.lines, hit.lid);
  const fresh = await newWindows(guest, base);
  const opened = [...fresh.pops, ...fresh.others];
  const left = await closeNew(guest, base);
  const wnd = inc.lines.filter((l) => LBUTTON.test(l));
  const note = `${label}: input: no left-button line in lift/runtime; WM_LBUTTONDOWN in ${counts.down.in} out ${counts.down.out} (own lid ${hit.lid}: in ${counts.down.partIn} out ${counts.down.partOut}); WM_LBUTTONUP in ${counts.up.in} out ${counts.up.out} (own lid: in ${counts.up.partIn} out ${counts.up.partOut}); CreateWindow ${counts.createWindow}; new windows ${opened.length} (${opened.map((w) => `lid ${w.lid} ${w.cls}`).join(', ') || 'none'}); lines received ${inc.received}${inc.limited ? '; engine log at its limit (last 20000 lines)' : ''}`;
  const row = {
    part: slug, found: true, lid: hit.lid, cls: spec.cls, n: spec.n, rect, centre, dpr,
    counts, opened: opened.map((w) => ({ lid: w.lid, cls: w.cls })), leftOpen: left.length,
    log: { from: from.length, to: inc.length, received: inc.received, limited: inc.limited, lines: inc.lines.length },
    wndproc: wnd.slice(0, WNDPROC_MAX),
    createWindow: inc.lines.filter((l) => l.startsWith('window-api: CreateWindow')).map(short),
  };
  return { found: true, note, row };
}

export default defineScenario({
  id: 'topbar/lclick-chain-probe',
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
