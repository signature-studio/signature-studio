// topbar/wheel-chain-probe (Issue #3183): where the chain of one wheel notch stops, at the top bar's part TQuickEditToolBar #1 (tquickedittoolbar, the part of topbar/wheel-tquickedittoolbar) on the 4k-dpr1 and 4k-dpr2 displays.
// The part is probed as topbar/lclick-chain-probe does, with the wheel: its centre gets one notch (guest.wheel, up, 120 x DPR) with a real mouse, 1200 ms are waited, and the new windows are closed.
// The window-API trace is on from before the wheel (off again at the end). The chain's three stages, from the engine log's increment (from its length before the wheel):
// the input (the `hit: wheel` line: the window the event went to, final=), the window procedure's wndproc: in and out lines of WM_MOUSEWHEEL (out carries ret; the lid tells whether the part's own procedure got it),
// and the window-API lines between the part's own in and out lines (the calls its procedure made). The window-API lines that name the part's window (its hwnd) are kept too, wherever they are.
// results keep the input lines, the wndproc: lines (60 at most), the window-API lines inside the span and those naming the hwnd (60 at most each, 180 characters each); the others are counted only.
// At the log's limit (ENGINE_LOG_LIMIT lines) the increment is read from the last 20000 lines, as lclick-chain-probe does.
// A probe: it covers no feature and judges no effect. ok needs the part found with an area and the engine engine-idle; the new windows do not change ok.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';

const PARTS = ['tquickedittoolbar'];
const WAIT_MS = 1200;
const ENGINE_LOG_LIMIT = 50000;
const TAIL_LINES = -20000;
const WHEEL_NOTCH = 120;
const INPUT_MAX = 8;
const WNDPROC_MAX = 60;
const WINDOW_API_MAX = 60;
const LINE_CHARS = 180;
/** the engine's trace lines (its stderr, kept with the `[err] ` prefix): the input line of a wheel (`hit: wheel `, not hwheel), the wndproc: lines of WM_MOUSEWHEEL and WM_MOUSEHWHEEL, and the window-API lines */
const TRACE = /^(?:\[err\] )?(?:hit: wheel |wndproc: (?:in|out) .* WM_MOUSE(?:WHEEL|HWHEEL) wp=|window-api: )/;
/** one wndproc: line of a wheel message (lift/runtime/ss_win.c, ss_win_trace_wndproc): its phase, its api, its window's hwnd and lid, its message, and its ret (out lines only) */
const WHEEL = /^wndproc: (in|out) (\S+) (0x[0-9a-f]+) lid=(\d+) .* (WM_MOUSE(?:WHEEL|HWHEEL)) wp=\S+ lp=\S+(?: ret=(\S+))?$/;

const short = (l) => String(l).slice(0, LINE_CHARS);

/** the engine log's length and count (every line received) before the wheel */
const mark = (guest) => guest.ev('({ length: window.__app.engineLog().length, total: window.__app.engineCount() })');

/** the engine log's length and count now, and its trace lines from the mark: from the last 20000 lines when the log is at its limit (then, too, the lines of earlier parts can be in them) */
async function increment(guest, from) {
  const read = `(() => { const log = window.__app.engineLog(); const limited = ${from.length} >= ${ENGINE_LOG_LIMIT} || log.length >= ${ENGINE_LOG_LIMIT}; const start = limited ? ${TAIL_LINES} : ${from.length}; return { length: log.length, total: window.__app.engineCount(), limited, lines: log.slice(start).filter((l) => ${TRACE}.test(String(l))) }; })()`;
  const r = await guest.ev(read);
  return { length: Number(r.length), received: Number(r.total) - from.total, limited: r.limited === true, lines: r.lines.map((l) => String(l).replace(/^\[err\] /, '')) };
}

/** one wndproc: line of a wheel message, parsed (null for any other line) */
function wheelRow(line) {
  const m = WHEEL.exec(line);
  return m === null ? null : { phase: m[1], api: m[2], hwnd: m[3], lid: Number(m[4]), msg: m[5], ret: m[6] ?? null };
}

/** the counts of the increment's lines: the input lines, the WM_MOUSEWHEEL and WM_MOUSEHWHEEL lines by phase, in all and in the part's own window (its lid) */
function tally(lines, lid) {
  const rows = lines.map(wheelRow).filter((r) => r !== null);
  const count = (phase, own) => rows.filter((r) => r.phase === phase && (!own || r.lid === lid)).length;
  return {
    input: lines.filter((l) => l.startsWith('hit: wheel ')).length,
    in: count('in', false),
    out: count('out', false),
    partIn: count('in', true),
    partOut: count('out', true),
    windowApi: lines.filter((l) => l.startsWith('window-api: ')).length,
  };
}

/** the window-API lines of the part's own in and out lines (the first in and the first out after it with its lid): the lines between them, in order, and the lines that name the part's hwnd (wherever they are) */
function spanOf(lines, lid) {
  const rows = lines.map((l, k) => ({ k, l, w: wheelRow(l) }));
  const inAt = rows.find((r) => r.w && r.w.phase === 'in' && r.w.lid === lid);
  const outAt = inAt ? rows.find((r) => r.k > inAt.k && r.w && r.w.phase === 'out' && r.w.lid === lid) : undefined;
  const api = rows.filter((r) => r.l.startsWith('window-api: '));
  const inside = inAt && outAt ? api.filter((r) => r.k > inAt.k && r.k < outAt.k).map((r) => r.l) : [];
  const own = inAt ? new RegExp(`${inAt.w.hwnd}(?![0-9a-fA-F])`) : null;
  const named = own ? api.filter((r) => own.test(r.l)).map((r) => r.l) : [];
  return { inside, named, hwnd: inAt ? inAt.w.hwnd : null, outside: api.length - inside.length };
}

/** one part: its place, the wheel notch at its centre with the trace on, the counts of the increment, and the new windows (closed after the record) */
async function probe(guest, slug) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  const dpr = await guest.ev('window.devicePixelRatio');
  const label = `${slug} (${spec.cls} #${spec.n})`;
  if (rect === null || rect.w < 1 || rect.h < 1) {
    return { found: false, note: `${label}: no shown ${spec.cls} #${spec.n} with an area in the window table; no wheel`, row: { part: slug, found: false, lid: hit ? hit.lid : null, rect, dpr } };
  }
  const centre = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  const base = await openLids(guest);
  await guest.ev('window.__app.windowApiTrace(true)');
  const from = await mark(guest);
  await guest.wheel(centre.x, centre.y, 1, WHEEL_NOTCH * dpr);
  await sleep(WAIT_MS);
  const inc = await increment(guest, from);
  const counts = tally(inc.lines, hit.lid);
  const span = spanOf(inc.lines, hit.lid);
  const fresh = await newWindows(guest, base);
  const opened = [...fresh.pops, ...fresh.others];
  const left = await closeNew(guest, base);
  const wnd = inc.lines.filter((l) => WHEEL.test(l));
  const note = `${label}: input hit: wheel ${counts.input}; WM_MOUSEWHEEL in ${counts.in} out ${counts.out} (own lid ${hit.lid}: in ${counts.partIn} out ${counts.partOut}); window-api in the part's span ${span.inside.length}, naming hwnd ${span.hwnd ?? 'none'} ${span.named.length}, outside the span ${span.outside}; new windows ${opened.length} (${opened.map((w) => `lid ${w.lid} ${w.cls}`).join(', ') || 'none'}); lines received ${inc.received}${inc.limited ? '; engine log at its limit (last 20000 lines)' : ''}`;
  const row = {
    part: slug, found: true, lid: hit.lid, cls: spec.cls, n: spec.n, rect, centre, dpr,
    counts, hwnd: span.hwnd, opened: opened.map((w) => ({ lid: w.lid, cls: w.cls })), leftOpen: left.length,
    log: { from: from.length, to: inc.length, received: inc.received, limited: inc.limited, lines: inc.lines.length },
    input: inc.lines.filter((l) => l.startsWith('hit: wheel ')).slice(0, INPUT_MAX).map(short),
    wndproc: wnd.slice(0, WNDPROC_MAX).map(short),
    windowApiInSpan: span.inside.slice(0, WINDOW_API_MAX).map(short),
    windowApiNamingHwnd: span.named.slice(0, WINDOW_API_MAX).map(short),
    windowApiOutside: span.outside,
  };
  return { found: true, note, row };
}

export default defineScenario({
  id: 'topbar/wheel-chain-probe',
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
