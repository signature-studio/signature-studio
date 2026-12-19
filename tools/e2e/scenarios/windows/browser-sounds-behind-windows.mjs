// windows/browser-sounds-behind-windows (#2381, L-056): the Browser's Sounds face (a WebView2 iframe over the desktop canvas) is cut by the FL windows in front of it.
// At the first idle the Sounds tab is pressed, and the Welcome (a top-level window, away from the Browser at first) is dragged over the face. Where the two meet (the overlap):
// the face does not answer (elementFromPoint), the engine's front list has the window's rectangle, the window table has it as the front-most window (it is drawn bottom to top),
// and the screen shows the window's own pixels (the screen against the engine's picture). Then the Welcome is closed, and the File menu (a top-level drop-down) is opened over
// the face: the same holds for it, including its bottom rows. An uncovered part of the same face remains hit-testable throughout.
import { defineScenario } from '../../lib/scenario.mjs';
import { POPUP, openMenu, picture, waitGone, windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { clipRect } from '../../lib/picture.mjs';
import { clearProblems, closeWelcome, dismissProblems, noThanks, sleep, waitProjectOpen } from '../../lib/flow.mjs';
import { place } from '../../lib/layout.mjs';
import { done, presented, welcomeAtStart } from '../../lib/windows.mjs';

const STRIP = 107;
const MENU_BOTTOM = 24;
/** the share of the overlap's pixels that may differ between the screen and the engine's picture (a hover or a blink, not a face) */
const MAX_DIFF = 0.01;

/** the Sounds face in guest px (the iframe of the WebView2 controller), or null when no face has geometry */
const face = (guest) => guest.ev(`(() => {
  const d = document.getElementById('desktop').getBoundingClientRect();
  const s = window.__app.screen.guest;
  const kx = d.width / s.width, ky = d.height / s.height;
  const f = document.querySelector('iframe[data-ss-webview2]');
  if (!f) return null;
  const r = f.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  return { id: f.getAttribute('data-ss-webview2-id'), x: (r.left - d.x) / kx, y: (r.top - d.y) / ky, w: r.width / kx, h: r.height / ky };
})()`);

/** Sample the WebView2 hit targets, and separately count hits belonging to the selected controller. */
const answers = (guest, r, id) => guest.ev(`(() => {
  const d = document.getElementById('desktop').getBoundingClientRect();
  const s = window.__app.screen.guest;
  const kx = d.width / s.width, ky = d.height / s.height;
  let n = 0, byFace = 0, byController = 0;
  for (let gy = ${r.y} + 3; gy < ${r.y} + ${r.h} - 3; gy += 12) for (let gx = ${r.x} + 3; gx < ${r.x} + ${r.w} - 3; gx += 12) {
    n++;
    const el = document.elementFromPoint(d.x + (gx + 0.5) * kx, d.y + (gy + 0.5) * ky);
    if (!el?.matches('iframe[data-ss-webview2]')) continue;
    byFace++;
    if (el.getAttribute('data-ss-webview2-id') === ${JSON.stringify(id)}) byController++;
  }
  return { n, byFace, byController };
})()`);

async function faceAnswers(guest, r, f) {
  const a = await answers(guest, r, f.id);
  return a.n > 0 && a.byController === a.n;
}

/** the rectangle r is in the engine's front list (l, t, r, b of each window painted over the face, in guest px) */
const inFront = (front, r) => {
  for (let i = 0; i + 3 < front.length; i += 4) {
    if (front[i] === r.x && front[i + 1] === r.y && front[i + 2] === r.x + r.w && front[i + 3] === r.y + r.h) return true;
  }
  return false;
};

/** the rectangle r meets the face's rectangle f (guest px) */
const meets = (r, f) => r.x < f.x + f.w && r.x + r.w > f.x && r.y < f.y + f.h && r.y + r.h > f.y;

/** the part of the window w that the face f covers, in whole guest px (w is the window's own rectangle) */
const overlap = (w, f) => {
  const x0 = Math.max(w.x, Math.floor(f.x)), y0 = Math.max(w.y, Math.floor(f.y));
  const x1 = Math.min(w.x + w.w, Math.ceil(f.x + f.w)), y1 = Math.min(w.y + w.h, Math.ceil(f.y + f.h));
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
};

/** the front-most top-level window at the point p: the window table is drawn bottom to top, so it is the last one that holds p */
const frontmostAt = (t, p) => {
  let hit = null;
  for (const w of t.top) if (p.x >= w.x && p.x < w.x + w.w && p.y >= w.y && p.y < w.y + w.h) hit = w;
  return hit;
};

/** the pixels of the rectangle r (whole guest px, 4k-dpr1: one screen px per guest px) that the screen shows differently from the engine's picture */
async function screenDiff(guest, r, bottom) {
  const pic = await picture(guest);
  const c = clipRect(pic, r);
  if (c === null || r.w <= 0 || r.h <= 0) return { n: 0, diff: 0 };
  const [x0, y0, x1, y1] = c;
  const scr = await presented(guest, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  let diff = 0, bottomDiff = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const a = y * pic.stride + 4 * x, b = (y - y0) * scr.stride + 4 * (x - x0);
      if (pic.bytes[a] !== scr.bytes[b] || pic.bytes[a + 1] !== scr.bytes[b + 1] || pic.bytes[a + 2] !== scr.bytes[b + 2]) {
        diff++;
        if (y >= bottom) bottomDiff++;
      }
    }
  }
  return { n: (x1 - x0) * (y1 - y0), diff, bottomPixels: (x1 - x0) * Math.max(0, y1 - Math.max(y0, bottom)), bottomDiff };
}

/** one window in front of the face: it meets the face, the engine's front list has it, the face answers none of the points where they meet, the screen shows the window there, and the table has it front-most */
async function frontOf(guest, r, f, openArea, bottomRows = 0) {
  const current = await face(guest);
  if (current?.id !== f.id) return { ok: false, face: false };
  f = current;
  const o = overlap(r, f);
  const front = await guest.ev('window.__app.webview2Front()');
  const a = await answers(guest, o, f.id);
  const uncovered = await faceAnswers(guest, openArea, f);
  const bottom = r.y + r.h - bottomRows;
  const s = await screenDiff(guest, o, bottom);
  const table = await windowTable(guest);
  const cx = o.x + o.w / 2;
  const top = frontmostAt(table, { x: cx, y: o.y + o.h / 2 });
  const bottomOk = bottomRows === 0 || (
    o.y <= bottom && o.y + o.h === r.y + r.h && s.bottomPixels > 0 && s.bottomDiff / s.bottomPixels <= MAX_DIFF &&
    frontmostAt(table, { x: cx, y: bottom + bottomRows / 2 })?.lid === r.lid
  );
  const listed = inFront(front, r);
  const ok = meets(r, f) && listed && uncovered && a.n > 0 && a.byFace === 0 && s.n > 0 && s.diff / s.n <= MAX_DIFF && top?.lid === r.lid && bottomOk;
  return { ok, face: true, meets: meets(r, f), inFront: listed, uncovered, ...a, diff: s.diff, pixels: s.n, bottomOk, bottomDiff: s.bottomDiff, bottomPixels: s.bottomPixels, frontmost: top ? { lid: top.lid, cls: top.cls } : null };
}

export default defineScenario({
  id: 'windows/browser-sounds-behind-windows',
  covers: ['windows/browser/sounds-behind'],
  displays: ['4k-dpr1'],
  atStartup: true,
  async run({ guest }) {
    const { state, welcome, usagePrompt } = await welcomeAtStart(guest);
    if (!welcome) return done(false, { state }, [`no Welcome window at first idle (state ${state})`]);
    if (usagePrompt) await noThanks(guest);
    const strip = absoluteRect(await windowTable(guest), STRIP);
    if (!strip) return done(false, {}, [`the Browser tab strip (lid ${STRIP}) is not in the table`]);
    const tab = place(strip, 22 / 352, 18 / 36);
    await guest.click(tab.x, tab.y);
    await sleep(900);
    const f = await face(guest);
    if (!f?.id) return done(false, { face: f }, ['the Sounds face is not shown']);
    const openArea = { x: Math.round(f.x + f.w / 4), y: Math.round(f.y + f.h * 3 / 4), w: 24, h: 24 };
    if (!await faceAnswers(guest, openArea, f)) return done(false, { face: f }, ['the uncovered Sounds face does not answer before the overlap']);

    const from = { x: welcome.x + 300, y: welcome.y + 12 };
    await guest.drag(from, { x: from.x - 1300, y: from.y - 560 }, 20);
    await sleep(1200);
    const moved = (await windowTable(guest)).top.find((w) => w.lid === welcome.lid) ?? null;
    if (!moved) return done(false, { face: f }, ['the Welcome window is gone after the drag']);
    const w = await frontOf(guest, moved, f, openArea);

    // the Welcome is modal: the menu takes its clicks only once it is closed, and the default project is open then (as startDefault waits)
    const titleBefore = (await guest.state())?.title ?? null;
    await closeWelcome(guest, { retries: 1 });
    await waitGone(guest, [welcome.lid], 10000);
    const end = await waitProjectOpen(guest, titleBefore, 120000);
    if (!end.opened) return done(false, { face: f, welcome: w }, ['the default project did not open after the Welcome closed']);
    await dismissProblems(guest);
    await clearProblems(guest, { settleMs: 1500, limitMs: 6000 });
    const before = (await windowTable(guest)).top.map((x) => x.lid);
    await openMenu(guest, 'File');
    await sleep(800);
    const menu = (await windowTable(guest)).top.find((x) => x.cls === POPUP && !before.includes(x.lid)) ?? null;
    if (!menu) return done(false, { face: f, welcome: w }, ['the File menu did not open']);
    const m = await frontOf(guest, menu, f, openArea, MENU_BOTTOM);
    await guest.escape();
    const closed = await waitGone(guest, [menu.lid], 5000);
    const restored = closed && await guest.waitFor(() => faceAnswers(guest, overlap(menu, f), f), 3000, 'Sounds hit targets after closing File');

    const ok = w.ok && m.ok && restored === true;
    const part = (x) => (x.face ? `meets the face ${x.meets}, in the front list ${x.inFront}, face answers ${x.byFace} of ${x.n} points, uncovered face answers ${x.uncovered}, screen differs from the picture at ${x.diff} of ${x.pixels} pixels, front-most ${x.frontmost?.cls} lid ${x.frontmost?.lid}` : 'the face is gone');
    const notes = [
      `Welcome dragged to (${moved.x}, ${moved.y}) ${moved.w}x${moved.h}: ${part(w)}`,
      `File menu at (${menu.x}, ${menu.y}) ${menu.w}x${menu.h}: ${part(m)}`,
      `File menu bottom ${MENU_BOTTOM} px: ${m.bottomDiff} of ${m.bottomPixels} pixels differ, bottom check ${m.bottomOk}; Sounds hits restored after close ${restored === true}`,
    ];
    return done(ok, { face: f, welcome: w, menu: m, restored: restored === true }, notes);
  },
});
