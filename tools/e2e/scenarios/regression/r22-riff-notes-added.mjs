// R22 (Issue #1674) riff-notes-added: the riff machine (Piano roll > TOOLS > Riff machine) puts its riff's notes into the Piano roll's grid.
// Expectation: Accept on the riff window adds the notes, so the grid's picture changes by at least RIFF_MIN_CHANGED pixels; Cancel (the window's close box) changes
// it by none. The thin vertical lines that move in the grid (the playback and the velocity lane's bars) and the grid's cursor column (notesChanged) are left out of the count.
// The engine is engine-idle 3 s after.
import { changedIn, lidsOf, MENU_BAR, openMenuLabel, PIANO_ROLL, picture, rect, result, sleep, startDefault, table, waitRow } from './common.mjs';
import { dismissPopups } from './r15-riff-machine-open.mjs';

const SCENARIO = {
  name: 'riff-notes-added',
  report: 'R22',
  expect: 'Piano roll > TOOLS > Riff machine: Accept adds the riff notes (the Piano roll grid changes by at least 5000 px, the thin lines and the cursor column left out), Cancel changes none; the engine is engine-idle 3 s after',
  expectFail: null,
  covers: ['windows/piano/riff'],
};
const TOOLS_LABEL = { fx: 0.819, fy: 0.45 };
const RIFF_DOWNS = 4;
const MENU_OPEN_ATTEMPTS = 3;
// the riff window's places, as fractions of its rectangle (the window table): Accept (lower right) and the close box (Cancel). Pressed on HEAD at 4k-dpr1 and 4k-dpr2:
// Accept closes the window with the notes, Cancel closes it with none.
const RIFF_PLACE = { accept: { fx: 0.958, fy: 0.953 }, cancel: { fx: 0.955, fy: 0.03 } };
// the grid of the Piano roll as insets of its window's rectangle (the keys, the ruler and the scroll bars left out): measured on HEAD at DPR 1 (the window 974 x 779 guest px).
// The layout scales with the window, so the insets are fractions of it (the same at DPR 2)
const GRID = { left: 0.023, top: 0.092, right: 0.023, bottom: 0.051 };
// a changed part that is at most LINE_W px wide and at least LINE_H px high is a thin line (the playback line, the velocity lane's bars), not notes.
// A column where at least CURSOR_SHARE of the rectangle's rows changed is a cursor column of the grid (the Piano roll's column left behind when the riff machine closes:
// 47,158 px at DPR 2 in CI on #1676, at a place that differs from run to run), not notes either; it is left out before the parts are counted.
const LINE_W = 24, LINE_H = 60;
const CURSOR_SHARE = 0.8;
// the changed pixels of the grid that count as notes added. Measured on HEAD (one run each; the lines left out): 4k-dpr1: Accept 41,241 px, Cancel 0 px
// (the lines alone changed 11,169 px); 4k-dpr2: Accept 82,493 px, Cancel 0 px (the lines 25,534 px). On the PR branch with the cursor column left out (#1674, one run each):
// 4k-dpr1: Accept 50,865 px, Cancel 0 px; 4k-dpr2: Accept 101,774 px, Cancel 0 px
const RIFF_MIN_CHANGED = 5000;

const gridOf = (r) => ({ x: r.x + GRID.left * r.w, y: r.y + GRID.top * r.h, w: r.w * (1 - GRID.left - GRID.right), h: r.h * (1 - GRID.top - GRID.bottom) });

/** the settled picture: the rectangle's pixels are the same in two reads 300 ms apart, or the limit passes (`still` is false then; the picture is read either way) */
async function settledPicture(guest, r, ms = 4000) {
  const t0 = Date.now();
  let pic = await picture(guest);
  for (;;) {
    await sleep(300);
    const next = await picture(guest);
    if (changedIn(pic, next, r).n === 0) return { pic: next, still: true };
    if (Date.now() - t0 >= ms) return { pic: next, still: false };
    pic = next;
  }
}

/** the changed pixels of a rectangle that are not thin lines: the parts (8-connected) at most LINE_W wide and at least LINE_H high are left out */
function notesChanged(a, b, r) {
  const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(a.w, Math.ceil(r.x + r.w)), y1 = Math.min(a.h, Math.ceil(r.y + r.h));
  const w = Math.max(0, x1 - x0), h = Math.max(0, y1 - y0);
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y0 + y) * a.stride + 4 * (x0 + x), j = (y0 + y) * b.stride + 4 * (x0 + x);
    if (a.bytes[i] !== b.bytes[j] || a.bytes[i + 1] !== b.bytes[j + 1] || a.bytes[i + 2] !== b.bytes[j + 2]) mask[y * w + x] = 1;
  }
  const colChanged = new Uint32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) colChanged[x] += mask[y * w + x];
  for (let x = 0; x < w; x++) if (colChanged[x] >= CURSOR_SHARE * h) for (let y = 0; y < h; y++) mask[y * w + x] = 0;
  const seen = new Uint8Array(w * h);
  let notes = 0;
  for (let s = 0; s < w * h; s++) {
    if (!mask[s] || seen[s]) continue;
    const stack = [s];
    seen[s] = 1;
    let minX = w, minY = h, maxX = -1, maxY = -1, n = 0;
    while (stack.length > 0) {
      const i = stack.pop();
      const x = i % w, y = (i - x) / w;
      n++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (mask[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
      }
    }
    const cw = maxX - minX + 1, ch = maxY - minY + 1;
    if (!(cw <= LINE_W && ch >= LINE_H)) notes += n;
  }
  return notes;
}

/** true when the window is gone from the window table within `ms` (read every 200 ms) */
async function waitGone(guest, lid, ms) {
  for (const t0 = Date.now(); ;) {
    if (!(await table(guest)).some((w) => w.lid === lid && w.vis)) return true;
    if (Date.now() - t0 >= ms) return false;
    await sleep(200);
  }
}

/**
 * one run of the riff machine from TOOLS: accept true presses the riff window's Accept place, false its close box (Cancel). The pointer rests on the TOOLS label (on the
 * menu bar, not the grid) while the grid's picture is read: before the menu opens, and 3 s after the riff window closed.
 */
async function riffOnce(guest, area, accept) {
  const bar = (await table(guest)).find((w) => w.cls === MENU_BAR && w.child && w.ay < 60);
  if (!bar) return { opened: false, pressed: false, gone: false, still: false, changed: 0, label: null };
  const park = await guest.pointAt(bar.ax + TOOLS_LABEL.fx * bar.w, bar.ay + TOOLS_LABEL.fy * bar.h);
  await guest.move(park);
  const before = await settledPicture(guest, area);
  const base = lidsOf(await table(guest));
  let riff = null;
  for (let attempt = 1; attempt <= MENU_OPEN_ATTEMPTS && riff === null; attempt++) {
    const clear = await dismissPopups(guest, { forceEscape: attempt > 1 });
    if (!clear.cleared) break;
    await guest.focusDesktop();
    if (!(await openMenuLabel(guest, TOOLS_LABEL.fx, TOOLS_LABEL.fy))) continue;
    await guest.focusDesktop();
    for (let i = 0; i < RIFF_DOWNS; i++) { await guest.key('ArrowDown', 'ArrowDown', 40); await sleep(250); }
    await guest.key('Enter', 'Enter', 13);
    const hit = await waitRow(guest, (w) => !w.child && w.vis && /riff/i.test(w.text) && !base.includes(w.lid), 15000);
    if (hit.row) riff = hit.row;
  }
  if (riff === null) return { opened: false, pressed: false, gone: false, still: before.still, changed: 0, label: null };
  const place = accept ? RIFF_PLACE.accept : RIFF_PLACE.cancel;
  await guest.click(riff.ax + place.fx * riff.w, riff.ay + place.fy * riff.h);
  const gone = await waitGone(guest, riff.lid, 10000);
  await sleep(3000);
  await guest.move(park);
  const after = await settledPicture(guest, area);
  return { opened: true, pressed: true, gone, still: before.still, changed: notesChanged(before.pic, after.pic, area), label: riff.text };
}

export default {
  ...SCENARIO,
  async run({ guest, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    await guest.key('F7', 'F7', 118);
    const pr = await waitRow(guest, (w) => w.cls === PIANO_ROLL && /^Piano roll/.test(w.text), 15000);
    if (!pr.row) return result(false, (await guest.state())?.state ?? null, [...start.notes, 'no Piano roll window after F7']);
    const area = gridOf(rect(pr.row));
    const notes = [...start.notes];
    const cancel = await riffOnce(guest, area, false);
    const accept = await riffOnce(guest, area, true);
    const state = (await guest.state())?.state ?? null;
    const ok = cancel.opened && cancel.pressed && cancel.gone && cancel.changed < RIFF_MIN_CHANGED
      && accept.opened && accept.pressed && accept.gone && accept.changed >= RIFF_MIN_CHANGED && state === 'engine-idle';
    notes.push(`riff machine control (Cancel, close box): "${cancel.label}" opened ${cancel.opened}, closed ${cancel.gone}, grid changed ${cancel.changed} px (must be under ${RIFF_MIN_CHANGED}; the picture still before ${cancel.still})`);
    notes.push(`riff machine (Accept): "${accept.label}" opened ${accept.opened}, closed ${accept.gone}, grid changed ${accept.changed} px (need ${RIFF_MIN_CHANGED}; the picture still before ${accept.still}); engine ${state}`);
    log(notes.at(-1));
    return result(ok, state, notes, { cancel: { changed: cancel.changed }, accept: { changed: accept.changed } });
  },
};
