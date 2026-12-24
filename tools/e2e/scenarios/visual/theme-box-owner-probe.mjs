// visual/theme-box-owner-probe: a diagnosis, not a judgement (Issue #2677): ok is always true. On the Theme page of the Settings window (F10) first no tile is pressed ('no press').
// The desk-coloured box over the tiles (#05070a; guest px x 1686 to 2154, y 803 to 1402 at 4k-dpr1; Issue #2338) is read: its centre, points inside and outside it,
// the top-level windows over it (drawing order, 1 = bottom), the topmost window at the Dark tile, and the engine log's WebView2 lines (put_Bounds, the painted
// pixels of K_PUT_RECT, fle: webview2 area). The last note gives the origin of the box, by originOf.
// Then the Dark tile is pressed (pickTheme, Issue #2852) and, with the Settings window closed, the box is read again with the same notes ('after Dark press'),
// so that each note of 'no press' pairs with the note of the same text after the press. The Ash sample tile is read in 'no press' as the Dark tile is (Issue #3099).
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect, subtree } from '../../lib/dump.mjs';
import { picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { closeSettings, openSettingsPage, pickTheme, tileOfTheme, tilePoint } from '../../lib/visual.mjs';

const SETTINGS = 'TMIDIForm', GRID = 'TQuickStringGrid', SCROLLER = 'TQuickScrollBoxScroller';
const PRESSED = 'Dark', SAMPLE = 'Ash';
const NO_PRESS = 'no press', AFTER_PRESS = `after ${PRESSED} press`;
const DESK = [5, 7, 10];
const BOX = { x: 1686, y: 803, w: 468, h: 599 };
const CENTRE = { x: 1920, y: 1100 };
const POINTS = [
  ['inside top-left', 1700, 820], ['inside bottom-right', 2140, 1385],
  ['outside left', 1670, 1100], ['outside right', 2170, 1100], ['outside above', 1920, 790], ['outside below', 1920, 1415],
];
const SEARCH_MARGIN = 40;
const PUT_BOUNDS = /webview2: \S+ \([^)]*\) id=(\d+) bounds=(-?\d+),(-?\d+),(-?\d+),(-?\d+)(?: origin=(-?\d+),(-?\d+))?/;
const PAINTED = /webview2: \S+ \([^)]*\) id=(\d+) painted (\d+) pixels with the desk colour/;
const HWND = /webview2: \S+ \([^)]*\) id=(\d+) hwnd=(0x[0-9a-fA-F]+|0)\b/;
const AREA = /fle: webview2 area: .*\blid (\d+)\b/;
const CLOSE = /webview2: Close \([^)]*\) id=(\d+)\b/;
const CAP = /webview2 debug log stops/;

const rgbAt = (pic, x, y) => {
  if (x < 0 || y < 0 || x >= pic.w || y >= pic.h) return null;
  const i = y * pic.stride + 4 * x;
  return [pic.bytes[i], pic.bytes[i + 1], pic.bytes[i + 2]];
};
const hexOf = (c) => (c ? `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}` : 'off-picture');
const rgbText = (c) => `${hexOf(c)} (rgb ${c ? c.join(', ') : '-'}), desk colour ${c && c.every((v, i) => v === DESK[i]) ? 'yes' : 'no'}`;
const isDesk = (c) => c !== null && c.every((v, i) => v === DESK[i]);
const inRect = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
const overlaps = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const sameRect = (a, b) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
const rectText = (r) => `(x ${r.x}, y ${r.y}, w ${r.w}, h ${r.h})`;
const topText = (t, wins) => (t ? `lid ${t.lid} ${t.cls}, drawn ${t.order} of ${wins.length}` : 'none (the desk)');

/** the top-level window drawn last (on top) at a guest point, with its drawing order (1 = bottom), or null */
function topAt(wins, x, y) {
  for (let i = wins.length - 1; i >= 0; i--) if (inRect(wins[i], x, y)) return { ...wins[i], order: i + 1 };
  return null;
}

/** the pixels of the desk colour inside a rectangle: their count and bounding box */
function deskExtent(pic, r) {
  let n = 0, x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let y = Math.max(0, r.y); y < Math.min(pic.h, r.y + r.h); y++) {
    for (let x = Math.max(0, r.x); x < Math.min(pic.w, r.x + r.w); x++) {
      if (!isDesk(rgbAt(pic, x, y))) continue;
      n++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return { n, bbox: n ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null };
}

/** the WebView2 lines of the engine log: the controllers' bounds (RECT, plus the client origin when logged), their painted pixels, and the hwnd of each id.
 * A controller that is closed (its Close line, uncapped) is dropped from the bounds: it cannot cover the box any more. */
async function engineLog(guest, mark) {
  const all = (await guest.ev('window.__app.engineLog()')) ?? [];
  // the hwnd of each id over the whole log: its put_ParentWindow line may come after the id's painted line
  const hwnd = new Map();
  for (const raw of all) {
    const m = HWND.exec(String(raw));
    if (m) hwnd.set(m[1], m[2]);
  }
  const bounds = new Map(), painted = [], area = [], closed = [], startupThemes = new Set(), themes = new Set();
  let cap = null;
  all.forEach((raw, i) => {
    const l = String(raw);
    let m;
    const theme = /[\\/]([^\\/]+?)\.flstheme\b/i.exec(l);
    if (theme) (i < mark ? startupThemes : themes).add(theme[1]);
    if ((m = PUT_BOUNDS.exec(l))) {
      const [, id, l0, t0, r0, b0, ox, oy] = m;
      const dx = ox === undefined ? null : Number(ox), dy = oy === undefined ? null : Number(oy);
      bounds.set(id, { l: Number(l0), t: Number(t0), r: Number(r0), b: Number(b0), origin: dx === null ? null : [dx, dy], i, line: l });
    } else if ((m = CLOSE.exec(l))) {
      bounds.delete(m[1]);
      closed.push({ i, line: l, id: m[1] });
    } else if ((m = PAINTED.exec(l))) {
      painted.push({ i, here: i >= mark, line: l, id: m[1], pixels: Number(m[2]), bounds: bounds.get(m[1]) ?? null, hwnd: hwnd.get(m[1]) ?? null });
    }
    if ((m = AREA.exec(l))) area.push({ i, here: i >= mark, line: l, lid: Number(m[1]) });
    if (cap === null && CAP.test(l)) cap = i;
  });
  return { mark, lines: all.length, painted, area, cap, closed, startupThemes: [...startupThemes], themes: [...themes], controllers: [...bounds].map(([id, b]) => ({ id, ...b })) };
}

/** the controller's rectangle on the desk (RECT plus the client origin, when it is logged) */
function deskRect(b) {
  if (!b || !b.origin) return null;
  const [ox, oy] = b.origin;
  return { x: b.l + ox, y: b.t + oy, w: b.r - b.l, h: b.b - b.t };
}

/** Rectangle overlap is not pixel ownership; a positive but partial fill can miss the centre.
 * The only positive evidence of a controller's fill is a painted line (written outside the WebView2 debug log cap) whose pixel count and rectangle are the box's.
 * Its count is the one at put_Bounds: a later fill of the surface (not logged per controller) makes the count differ, which is then undetermined too.
 * The area line is logged once per process, without a controller id, by the later fills only: its presence or absence does not decide the origin.
 * No window category: the logs have no positive evidence of a window's paint over the box, so a box with no attributed fill is undetermined. */
function originOf({ centre, search, wins, fills, area, covering, cap, closed }) {
  if (!isDesk(centre)) return '未確定（箱の中央がデスク色ではない）';
  const top = topAt(wins, CENTRE.x, CENTRE.y);
  if (top === null && covering.length === 0 && !wins.some((w) => overlaps(w, BOX))) return 'デスクの背景のみ（箱の範囲に重なる描画窓も、箱の中央を覆う controller もなし）';
  const solid = search.bbox && search.n === search.bbox.w * search.bbox.h;
  const fill = solid && fills.findLast((p) => p.pixels === search.n && sameRect(deskRect(p.bounds), search.bbox));
  if (fill) return `WebView2 controller の塗り（面が覆っていない）と推定: id ${fill.id}, painted line ${fill.i}: ${fill.line}, put_Bounds line ${fill.bounds.i}: ${fill.bounds.line}, 塗りの矩形と画素数が観測と一致`;
  const ids = covering.length ? covering.map((c) => `id ${c.id}`).join(', ') : 'なし（put_Bounds の記録で）';
  const put = covering.at(-1);
  const putText = put ? `put_Bounds line ${put.i}: ${put.line}` : '箱の中央を覆う put_Bounds の記録なし';
  const last = area.at(-1);
  const areaText = last ? `fle: webview2 area line ${last.i}: ${last.line}` : 'fle: webview2 area line の記録なし（この行はプロセスで 1 回・controller id なしのため、塗りを否定しない）';
  const capText = `WebView2 debug log cap: ${cap === null ? 'not reached' : `reached at line ${cap} (the other debug lines after it are not logged; the painted and put_ParentWindow hwnd lines are written outside it)`}`;
  return `未確定（箱に帰属できる塗りの記録なし。中央を覆う controller: ${ids}; 最上位の窓: ${top ? `lid ${top.lid} ${top.cls}` : 'なし'}; closed controllers ${closed.length}）: ${putText}; ${areaText}; ${capText}`;
}

async function logLength(guest) {
  return (await guest.ev('window.__app.engineLog().length').catch(() => 0)) ?? 0;
}

/** the theme files the engine names in its log: from the mark on (the engine opens the file of a pressed tile), and before it (the start of the page) */
const themeNote = (label, what, log) => `${label}: theme (${what}); theme files named in the engine log from line ${log.mark}: ${log.themes.join(', ') || 'none'}; before line ${log.mark}: ${log.startupThemes.join(', ') || 'none'} (not necessarily the active theme)`;

/** a tile's point read in a picture: its colour, whether it is inside the box, and the topmost window there (the Dark and the Ash tile alike) */
function tileReading(label, name, pt, pic, wins) {
  if (!pt) return { note: `${label}: ${name} tile: no point in view of the Theme grid`, rec: null };
  const x = Math.round(pt.x), y = Math.round(pt.y);
  const c = rgbAt(pic, x, y);
  const top = topAt(wins, x, y);
  return {
    note: `${label}: ${name} tile (tile ${tileOfTheme(name)}) point (${x}, ${y}): ${rgbText(c)}, inside the box: ${inRect(BOX, x, y) ? 'yes' : 'no'}, topmost window ${topText(top, wins)}`,
    rec: { x, y, rgb: c, inBox: inRect(BOX, x, y), top: top ? { lid: top.lid, cls: top.cls, order: top.order } : null },
  };
}

/** the box as the desk shows it now (the picture and the windows, the engine log from its mark): the desk-colour pixels, the centre and the points, the windows over the box, the
 * engine log's lines and the origin. Every note starts with the label, so the readings of 'no press' and 'after Dark press' pair. */
function boxReading(label, { pic, wins, log }, notes) {
  const centre = rgbAt(pic, CENTRE.x, CENTRE.y);
  const search = deskExtent(pic, { x: BOX.x - SEARCH_MARGIN, y: BOX.y - SEARCH_MARGIN, w: BOX.w + 2 * SEARCH_MARGIN, h: BOX.h + 2 * SEARCH_MARGIN });
  notes.push(`${label}: box (guest px x 1686 to 2154, y 803 to 1402): desk-colour pixels in x 1646 to 2194, y 763 to 1442: ${search.n}, bounding box ${search.bbox ? rectText(search.bbox) : 'none'}`);
  notes.push(`${label}: box centre (${CENTRE.x}, ${CENTRE.y}): ${rgbText(centre)}`);
  for (const [name, x, y] of POINTS) {
    const c = rgbAt(pic, x, y);
    notes.push(`${label}: box ${name} (${x}, ${y}): ${rgbText(c)}, topmost window ${topText(topAt(wins, x, y), wins)}`);
  }
  const over = wins.map((w, i) => ({ ...w, order: i + 1 })).filter((w) => overlaps(w, BOX));
  if (over.length === 0) notes.push(`${label}: windows over the box: none`);
  for (const w of over) {
    notes.push(`${label}: window over the box: lid ${w.lid} ${w.cls} "${w.title}" rect ${rectText(w)}, drawn ${w.order} of ${wins.length} (1 = bottom), covers the centre: ${inRect(w, CENTRE.x, CENTRE.y) ? 'yes' : 'no'}`);
  }
  notes.push(`${label}: engine log: ${log.lines} lines, this reading from line ${log.mark}; WebView2 debug log cap ${log.cap === null ? 'not seen' : `reached at line ${log.cap}`} (the cap applies to the other debug lines; the painted, put_Bounds, Close and put_ParentWindow hwnd lines are written outside it, the CreateCoreWebView2Controller line is not)`);
  notes.push(`${label}: controllers closed in the log (dropped from the bounds): ${log.closed.map((c) => `id ${c.id} at line ${c.i}`).join(', ') || 'none'}`);
  for (const p of log.painted) {
    const d = deskRect(p.bounds);
    const hwndText = p.hwnd ?? 'unknown (no hwnd line for this id in the log)';
    notes.push(`${label}: painted line ${p.i}${p.here ? ' (this reading)' : ''}: ${p.line}; bounds RECT (left, top, right, bottom) ${p.bounds ? `${p.bounds.l},${p.bounds.t},${p.bounds.r},${p.bounds.b}` : 'unknown'}, client origin ${p.bounds?.origin ? p.bounds.origin.join(',') : 'unknown'}, desk rect ${d ? rectText(d) : 'unknown'}, hwnd ${hwndText}`);
  }
  if (log.painted.length === 0) notes.push(`${label}: painted lines (desk colour): none in the log`);
  for (const a of log.area) notes.push(`${label}: fle: webview2 area line ${a.i}${a.here ? ' (this reading)' : ''}: ${a.line}`);
  if (log.area.length === 0) notes.push(`${label}: fle: webview2 area lines: none in the log`);
  const fills = log.painted.filter((p) => {
    const d = deskRect(p.bounds);
    return p.pixels > 0 && d && inRect(d, CENTRE.x, CENTRE.y);
  });
  const covering = log.controllers.filter((c) => {
    const d = deskRect(c);
    return d === null || inRect(d, CENTRE.x, CENTRE.y);
  });
  for (const c of covering) {
    const d = deskRect(c);
    notes.push(`${label}: controller covering the box centre, or with no known origin: id ${c.id}, put_Bounds line ${c.i}: ${c.line}, desk rect ${d ? rectText(d) : 'unknown'}`);
  }
  if (covering.length === 0) notes.push(`${label}: controllers covering the box centre: none in the log`);
  const origin = originOf({ centre, search, wins, fills, area: log.area, covering, cap: log.cap, closed: log.closed });
  notes.push(`${label}: box origin: ${origin}`);
  return {
    origin,
    box: { search: { n: search.n, bbox: search.bbox }, centre: centre ? centre.join(',') : null, windows: over.map((w) => ({ lid: w.lid, cls: w.cls, order: w.order })) },
    log: { lines: log.lines, cap: log.cap, painted: log.painted.length, fillsCentre: fills.length, area: log.area.length, closed: log.closed.map((c) => c.id), covering: covering.map((c) => c.id) },
  };
}

async function measure(ctx, notes, results) {
  const { guest } = ctx;
  const mark = await logLength(guest);
  results.wasOpen = (await guest.windows()).some((w) => w.cls === SETTINGS);
  const page = await openSettingsPage(guest, 'Theme');
  const kids = subtree(page.table, page.page.lid);
  const grid = kids.find((c) => c.cls === GRID), scroller = kids.find((c) => c.cls === SCROLLER);
  if (!grid || !scroller) throw new Error('the Theme page has no grid or no scroll bar');
  const gridRect = absoluteRect(page.table, grid.lid), scrollRect = absoluteRect(page.table, scroller.lid);
  const dark = await tilePoint(guest, gridRect, scrollRect, tileOfTheme(PRESSED));
  await sleep(1500);
  const pic = await picture(guest);
  const wins = await guest.windows();
  const settings = wins.find((w) => w.cls === SETTINGS) ?? null;
  const log = await engineLog(guest, mark);
  notes.push(`${NO_PRESS}: settings window: ${settings ? `lid ${settings.lid} ${rectText(settings)}` : 'none'}, open before the scenario: ${results.wasOpen}; grid ${rectText(gridRect)}, scroll bar ${rectText(scrollRect)}`);
  const darkRead = tileReading(NO_PRESS, PRESSED, dark, pic, wins);
  notes.push(darkRead.note);
  results.dark = darkRead.rec;
  notes.push(themeNote(NO_PRESS, 'no tile pressed', log));
  const reading = boxReading(NO_PRESS, { pic, wins, log }, notes);
  results.box = reading.box;
  results.log = reading.log;
  results.origin = reading.origin;
  results.themes = log.themes;
  // tilePoint scrolls the grid, so the Ash point is read in a picture taken after its own call (the Dark reading above is taken before it).
  // Guarded: a throw here must not reach run()'s catch, which would write the box origin as not measured after it has been computed.
  try {
    const ash = await tilePoint(guest, gridRect, scrollRect, tileOfTheme(SAMPLE));
    await sleep(1500);
    const ashRead = tileReading(NO_PRESS, SAMPLE, ash, await picture(guest), await guest.windows());
    notes.push(ashRead.note);
    results.ash = ashRead.rec;
  } catch (err) {
    notes.push(`${NO_PRESS}: ${SAMPLE} tile: not read: ${String(err?.message ?? err).slice(0, 300)}`);
    results.ash = null;
  }
}

/** the Dark tile is pressed (pickTheme opens the Settings window, presses the tile and closes the window), then the box is read on the main window */
async function measurePressed(ctx, notes, results) {
  const { guest } = ctx;
  const mark = await logLength(guest);
  // the press changes the theme that the shared page keeps (ensure in lib/visual.mjs keeps its own record of it): this scenario has a page of its own (ownPage)
  await pickTheme(guest, PRESSED);
  await sleep(1500);
  const pic = await picture(guest);
  const wins = await guest.windows();
  const settings = wins.find((w) => w.cls === SETTINGS) ?? null;
  const log = await engineLog(guest, mark);
  notes.push(`${AFTER_PRESS}: settings window: ${settings ? `lid ${settings.lid} ${rectText(settings)} (still open after the press)` : 'none (closed after the press)'}`);
  notes.push(`${AFTER_PRESS}: Dark tile (tile ${tileOfTheme(PRESSED)}) pressed by pickTheme; its point is not read after the press (the Settings window is closed)`);
  notes.push(themeNote(AFTER_PRESS, `the tile of ${PRESSED} pressed`, log));
  const reading = boxReading(AFTER_PRESS, { pic, wins, log }, notes);
  results.pressed = { settingsOpen: settings !== null, box: reading.box, log: reading.log, origin: reading.origin, themes: log.themes };
}

async function run(ctx) {
  const notes = [], results = {};
  try {
    await measure(ctx, notes, results);
  } catch (err) {
    notes.push(`${NO_PRESS}: not measured: ${String(err?.message ?? err).slice(0, 300)}`);
    notes.push(`${NO_PRESS}: box origin: 未確定（計測できなかった）`);
  } finally {
    const closed = await closeSettings(ctx.guest).catch(() => false);
    notes.push(`${NO_PRESS}: settings window closed: ${closed}`);
  }
  try {
    await measurePressed(ctx, notes, results);
  } catch (err) {
    notes.push(`${AFTER_PRESS}: not measured: ${String(err?.message ?? err).slice(0, 300)}`);
    notes.push(`${AFTER_PRESS}: box origin: 未確定（計測できなかった）`);
  } finally {
    const closed = await closeSettings(ctx.guest).catch(() => false);
    notes.push(`${AFTER_PRESS}: settings window closed: ${closed}`);
  }
  return { ok: true, engineState: (await ctx.guest.state().catch(() => null))?.state ?? null, notes, results };
}

export default defineScenario({
  id: 'visual/theme-box-owner-probe',
  covers: [],
  displays: ['4k-dpr1'],
  ownPage: true,
  run,
});
