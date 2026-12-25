// topbar/lclick-chain-probe (Issue #3149, #3187): where the chain of a left click stops, at three top-bar parts on the 4k-dpr1 and 4k-dpr2 displays: TQuickEditToolbarPanel #7, #8 and #12 (the parts of Issue #3111).
// Each part is probed as topbar/rclick-chain-probe does, with the left button: its centre is clicked with a real mouse (guest.click), 1200 ms are waited, and the new windows are closed.
// The window table is read again just before the click (the baseline of the new windows). The window-API trace is on from before the click (off again at the end).
// The chain's stages: the input (no line: lift/runtime writes an input line for the right button only, ss_input.c note_rbutton, so the left button's input is not counted), the wndproc: in and out
// lines of WM_LBUTTONDOWN and WM_LBUTTONUP (out carries ret; the lid tells whether the part's own window procedure got the message), the window-api CreateWindow lines, and the new windows.
// The interval (#3187): from the part's own WM_LBUTTONDOWN in line to its WM_LBUTTONUP out line (both included). Its lines are counted by window-api name and by wndproc: message (with phase and lid), and the other lines by their first word.
// The increment is read by engineLogSince (the count before the click), so a trimmed log (ENGINE_LOG_LIMIT lines) keeps it right; `lost` counts the lines the page no longer keeps.
// Results keep the left button's wndproc: lines (60 at most, whole lines) and the CreateWindow lines (180 characters each). The counts are logged in lines of at most COUNT_LINE_CHARS characters (a worker log line is cut at 2000 characters).
// A probe: it covers no feature and judges no effect. ok needs the three parts found with an area and the engine engine-idle; the new windows do not change ok.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';

const PARTS = ['tquickedittoolbarpanel-7', 'tquickedittoolbarpanel-8', 'tquickedittoolbarpanel-12'];
const WAIT_MS = 1200;
const WNDPROC_MAX = 60;
const LINE_CHARS = 180;
const COUNT_LINE_CHARS = 400;
const LEFT_MESSAGES = ['WM_LBUTTONDOWN', 'WM_LBUTTONUP'];
/** one window-api: line (window-api: <name> <argument> ...): its name */
const WINDOW_API = /^window-api: (\S+)/;
/** one wndproc: line (lift/runtime/ss_win.c, ss_win_trace_wndproc): its phase, its window's lid, and its message (msg=0x... when the message has no name); out lines carry ret, which is not read */
const WNDPROC = /^wndproc: (in|out|def) \S+ \S+ lid=(\d+) cls=".*?" style=\S+ ex=\S+ parent=\S+ (\S+) wp=\S+ lp=\S+(?: ret=\S+)?$/;

const short = (l) => String(l).slice(0, LINE_CHARS);

/** the engine's line count (every line received) before the left click */
const mark = (guest) => guest.ev('window.__app.engineCount()').then(Number);

/** the engine's lines received since the mark, the count now, and how many lines the page no longer keeps (lost) */
async function increment(guest, from) {
  const r = await guest.ev(`(() => { const s = window.__app.engineLogSince(${from}); return { lines: s.lines, lost: s.lost, total: window.__app.engineCount() }; })()`);
  const total = Number(r.total);
  return { total, received: total - from, lost: Number(r.lost), lines: r.lines.map((l) => String(l).replace(/^\[err\] /, '')) };
}

/** one wndproc: line, parsed (null for any other line) */
function wndproc(line) {
  const m = WNDPROC.exec(line);
  return m === null ? null : { phase: m[1], lid: Number(m[2]), msg: m[3] };
}

/** the click's interval: from the part's own WM_LBUTTONDOWN in line to its WM_LBUTTONUP out line (`to` is the last line when that UP out is not in the increment); null without an own DOWN in line */
function interval(rows, lid) {
  const from = rows.findIndex((r) => r !== null && r.phase === 'in' && r.msg === 'WM_LBUTTONDOWN' && r.lid === lid);
  if (from < 0) return null;
  const up = rows.findIndex((r, i) => i > from && r !== null && r.phase === 'out' && r.msg === 'WM_LBUTTONUP' && r.lid === lid);
  return { from, to: up < 0 ? rows.length - 1 : up, closed: up >= 0 };
}

/** the entries [key, count] of the keys, in the order of their first appearance */
function byKey(keys) {
  const m = new Map();
  for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
  return [...m];
}

/** the counts of the increment's lines: the left button's DOWN and UP lines (in and out, all windows and the part's own), the CreateWindow lines, and the interval's lines by window-api name, by wndproc: message, phase and lid, and by the first word of the other lines */
function tally(lines, lid) {
  const rows = lines.map(wndproc);
  const stage = (msg) => {
    const count = (phase, own) => rows.filter((r) => r !== null && r.msg === msg && r.phase === phase && (!own || r.lid === lid)).length;
    return { in: count('in', false), out: count('out', false), partIn: count('in', true), partOut: count('out', true) };
  };
  const span = interval(rows, lid);
  const inside = span === null ? [] : lines.slice(span.from, span.to + 1);
  const windowApi = [];
  const wnd = [];
  const other = [];
  inside.forEach((line, i) => {
    const api = WINDOW_API.exec(line);
    const row = rows[span.from + i];
    if (api) windowApi.push(api[1]);
    else if (row) wnd.push(`${row.msg} ${row.phase} lid=${row.lid}`);
    else other.push(line.split(/[:\s]/, 1)[0] || '(blank)');
  });
  return {
    span: span === null ? null : { lines: inside.length, closed: span.closed, after: lines.length - span.to - 1 },
    down: stage('WM_LBUTTONDOWN'),
    up: stage('WM_LBUTTONUP'),
    createWindow: lines.filter((l) => l.startsWith('window-api: CreateWindow')).length,
    windowApi: byKey(windowApi),
    wndproc: byKey(wnd),
    other: byKey(other),
  };
}

/** the entries as lines of at most COUNT_LINE_CHARS characters: `label: key n, key n`, with a continuation line for the rest */
function packed(label, entries) {
  if (entries.length === 0) return [`${label}: none`];
  const out = [];
  let cur = '';
  for (const [k, n] of entries) {
    const piece = `${k} ${n}`;
    if (cur !== '' && cur.length + piece.length + 2 > COUNT_LINE_CHARS) {
      out.push(cur);
      cur = '';
    }
    cur = cur === '' ? piece : `${cur}, ${piece}`;
  }
  out.push(cur);
  return out.map((l, i) => `${label}${i === 0 ? '' : ' (cont.)'}: ${l}`);
}

/** one part: its place, the left click at its centre with the trace on, the counts of the increment (logged by lines), and the new windows (closed after the record) */
async function probe(guest, slug, log) {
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
  const head = `${slug} (DPR ${dpr}, lid ${hit.lid})`;
  const spanText = counts.span === null
    ? 'no own WM_LBUTTONDOWN in line, so no interval'
    : `interval ${counts.span.lines} lines (UP out ${counts.span.closed ? 'in' : 'not in'} the increment; ${counts.span.after} lines after it)`;
  log(`${head}: ${spanText}; lines received ${inc.received}${inc.lost > 0 ? `, lost ${inc.lost}` : ''}`);
  for (const l of packed(`${head} window-api`, counts.windowApi)) log(l);
  for (const l of packed(`${head} wndproc`, counts.wndproc)) log(l);
  for (const l of packed(`${head} other`, counts.other)) log(l);
  const note = `${label}: input: no left-button line in lift/runtime; WM_LBUTTONDOWN in ${counts.down.in} out ${counts.down.out} (own lid ${hit.lid}: in ${counts.down.partIn} out ${counts.down.partOut}); WM_LBUTTONUP in ${counts.up.in} out ${counts.up.out} (own lid: in ${counts.up.partIn} out ${counts.up.partOut}); CreateWindow ${counts.createWindow}; new windows ${opened.length} (${opened.map((w) => `lid ${w.lid} ${w.cls}`).join(', ') || 'none'}); ${spanText}; lines received ${inc.received}${inc.lost > 0 ? `; lines lost ${inc.lost}` : ''}`;
  const leftLines = inc.lines.filter((l) => LEFT_MESSAGES.includes(wndproc(l)?.msg));
  const row = {
    part: slug, found: true, lid: hit.lid, cls: spec.cls, n: spec.n, rect, centre, dpr,
    counts, opened: opened.map((w) => ({ lid: w.lid, cls: w.cls })), leftOpen: left.length,
    log: { from, to: inc.total, received: inc.received, lost: inc.lost, lines: inc.lines.length },
    wndproc: leftLines.slice(0, WNDPROC_MAX),
    createWindow: inc.lines.filter((l) => l.startsWith('window-api: CreateWindow')).map(short),
  };
  return { found: true, note, row };
}

export default defineScenario({
  id: 'topbar/lclick-chain-probe',
  covers: [],
  displays: ['4k-dpr1', '4k-dpr2'],
  async run({ guest, log }) {
    const parts = [];
    try {
      for (const slug of PARTS) parts.push(await probe(guest, slug, log));
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
    }
    const engineState = (await guest.state())?.state ?? null;
    return { ok: parts.every((p) => p.found) && engineState === 'engine-idle', engineState, notes: parts.map((p) => p.note), results: parts.map((p) => p.row) };
  },
});
