// settings/diag-value-controls-places (Issue #2903): the places of two value controls the window table does not list. A diagnostic: ok is only the engine's state at the start and at the end.
// A place is a DPR 1 offset inside the settings window (dx, dy, from the window's top-left) and a size (w, h); DPR 2 scales it with the window's size (dpr1At, dpr1Of). The sizes are read from the picture.
// Autosave (File > Backup): the operation box is the topmost frame in the panel's picture (two lines of one colour a few rows apart, with a side at each end). The run presses its centre and closes the popup with Escape. Only a popup of at least two items is taken as the list; otherwise its items are 未測定. Nothing is chosen, so the value is not changed.
// Output device (Audio > Input / output): each item is chosen in turn. An item shows the Buffer length slider when the largest changed area below the row is a horizontal strip. The names are not readable, so no item is named.
// At the end the device goes back to the start item: the row is the same as at the start and the rest of the panel differs by less than the noise limit.
import fs from 'node:fs';
import path from 'node:path';
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';
import { picture } from '../../lib/common.mjs';
import { regionHash } from '../../lib/picture.mjs';
import { engineState, goTab, inPanel, itemPlace, onePopup, panelOnPage, SETTINGS_W1, withSettings } from '../../lib/settings.mjs';
import { parkPointer } from '../regression/r13-settings-general-scroll.mjs';

const ITEM_H = 19.5;
/** the drop-down's press point, as the panel's offset (the choice scenarios press it the same way) */
const OUTPUT_PRESS = { dx: 100, dy: 40 };
/** the Output device row as a band of the panel (DPR 1 dy and height): an assumption, not located from the picture. The press point lies in it; the changes inside it are not counted */
const OUTPUT_ROW = { dy: 28, h: 25 };
/** the operation box of the Autosave list (DPR 1 px): its top and bottom edges are this far apart, and each edge is this wide at least */
const BOX = { minW: 100, minH: 14, maxH: 28 };
/** the colour distance (the sum of the channel differences) from the background that makes a pixel a line pixel, and the distance that keeps two neighbours alike */
const LINE_MIN = 20;
const LINE_SIM = 12;
/** a changed area of fewer pixels than this at DPR 1 (scaled by area with the window) is noise, not a change */
const CHANGED_MIN_PX = 150;
/** the buffer area is a horizontal strip: at least 4 items wide and at most 2 items high (DPR 1 guest px) */
const STRIP = { minW: 4 * ITEM_H, maxH: 2 * ITEM_H };

export const inset = (r, m) => ({ x: r.x + m, y: r.y + m, w: r.w - 2 * m, h: r.h - 2 * m });

/** the picture's pixels of a rectangle, clipped: x0, y0 (inclusive) and x1, y1 (exclusive) */
function clipOf(pic, r) {
  return { x0: Math.max(0, Math.floor(r.x)), y0: Math.max(0, Math.floor(r.y)), x1: Math.min(pic.w, Math.ceil(r.x + r.w)), y1: Math.min(pic.h, Math.ceil(r.y + r.h)) };
}

const colorAt = (pic, x, y) => {
  const i = y * pic.stride + 4 * x;
  return [pic.bytes[i], pic.bytes[i + 1], pic.bytes[i + 2]];
};
const dist = (p, q) => Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]);

/** the most common colour of a rectangle (every second pixel): the panel's background */
export function backgroundOf(pic, r) {
  const c = clipOf(pic, r);
  const count = new Map();
  for (let y = c.y0; y < c.y1; y += 2) {
    for (let x = c.x0; x < c.x1; x += 2) {
      const k = colorAt(pic, x, y).join(',');
      count.set(k, (count.get(k) ?? 0) + 1);
    }
  }
  let best = '0,0,0';
  let n = -1;
  for (const [k, v] of count) if (v > n) { best = k; n = v; }
  return best.split(',').map(Number);
}

/** the horizontal lines of a rectangle: runs of at least minW pixels that differ from the background and stay alike ({ y, x0, x1 }) */
function linesIn(pic, r, bg, minW) {
  const c = clipOf(pic, r);
  const far = (p) => dist(p, bg) >= LINE_MIN;
  const out = [];
  for (let y = c.y0; y < c.y1; y++) {
    let x = c.x0;
    while (x < c.x1) {
      const p = colorAt(pic, x, y);
      let e = x;
      if (far(p)) {
        e = x + 1;
        while (e < c.x1 && far(colorAt(pic, e, y)) && dist(colorAt(pic, e, y), p) <= LINE_SIM) e++;
      }
      if (e - x >= minW) out.push({ y, x0: x, x1: e - 1 });
      x = Math.max(e, x + 1);
    }
  }
  return out;
}

/** the operation boxes of a rectangle, the topmost first: two lines of the same extent (2 px), BOX.minH..maxH rows apart, with a side at each end */
export function framesIn(pic, r, bg, sx, sy) {
  const minW = Math.round(BOX.minW * sx);
  const hMin = Math.round(BOX.minH * sy);
  const hMax = Math.round(BOX.maxH * sy);
  const lines = linesIn(pic, r, bg, minW);
  const byY = new Map();
  for (const l of lines) {
    if (!byY.has(l.y)) byY.set(l.y, []);
    byY.get(l.y).push(l);
  }
  const sideAt = (x, y0, y1) => {
    let n = 0;
    for (let y = y0 + 1; y < y1; y++) if (dist(colorAt(pic, x, y), bg) >= LINE_MIN) n++;
    return n >= 0.8 * (y1 - y0 - 1);
  };
  const frames = [];
  for (const top of lines) {
    for (let y2 = top.y + hMin; y2 <= top.y + hMax; y2++) {
      for (const bot of byY.get(y2) ?? []) {
        if (Math.abs(bot.x0 - top.x0) > 2 || Math.abs(bot.x1 - top.x1) > 2) continue;
        if (!sideAt(top.x0, top.y, y2) || !sideAt(top.x1, top.y, y2)) continue;
        frames.push({ x: top.x0, y: top.y, w: top.x1 - top.x0 + 1, h: y2 - top.y + 1 });
      }
    }
  }
  return frames.sort((a, b) => a.y - b.y || b.h - a.h);
}

/** the pixels of a rectangle that differ between two pictures, outside the band rows: their count, and the 8-connected areas of them, largest first */
function changesIn(a, b, r, band) {
  const c = clipOf(a, r);
  const W = Math.max(0, c.x1 - c.x0);
  const H = Math.max(0, c.y1 - c.y0);
  const mask = new Uint8Array(W * H);
  let n = 0;
  for (let y = c.y0; y < c.y1; y++) {
    if (y >= band.y0 && y < band.y1) continue;
    for (let x = c.x0; x < c.x1; x++) {
      const i = y * a.stride + 4 * x;
      const j = y * b.stride + 4 * x;
      if (a.bytes[i] === b.bytes[j] && a.bytes[i + 1] === b.bytes[j + 1] && a.bytes[i + 2] === b.bytes[j + 2]) continue;
      mask[(y - c.y0) * W + (x - c.x0)] = 1;
      n++;
    }
  }
  const seen = new Uint8Array(mask.length);
  const clusters = [];
  const stack = [];
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || seen[s]) continue;
    let count = 0, bx0 = Infinity, by0 = Infinity, bx1 = -1, by1 = -1;
    seen[s] = 1;
    stack.push(s);
    while (stack.length) {
      const k = stack.pop();
      const x = k % W, y = (k - x) / W;
      count++;
      bx0 = Math.min(bx0, x); by0 = Math.min(by0, y); bx1 = Math.max(bx1, x); by1 = Math.max(by1, y);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const q = ny * W + nx;
          if (mask[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
        }
      }
    }
    clusters.push({ n: count, box: { x: bx0 + c.x0, y: by0 + c.y0, w: bx1 - bx0 + 1, h: by1 - by0 + 1 } });
  }
  return { n, clusters: clusters.sort((p, q) => q.n - p.n) };
}

/** a guest px point as the DPR 1 offset (dx, dy) inside the settings window, from its top-left: the inverse of the window's scaling at its size now */
function dpr1At(x, y, win) {
  return {
    dx: Math.round(((x - win.x) * SETTINGS_W1.w) / win.w),
    dy: Math.round(((y - win.y) * SETTINGS_W1.h) / win.h),
  };
}

/** a box (guest px) as its DPR 1 offset (dx, dy) inside the settings window and its DPR 1 size (w, h) */
function dpr1Of(box, win) {
  return {
    ...dpr1At(box.x, box.y, win),
    w: Math.round((box.w * SETTINGS_W1.w) / win.w),
    h: Math.round((box.h * SETTINGS_W1.h) / win.h),
  };
}

const isStrip = (r) => r.w >= STRIP.minW && r.h <= STRIP.maxH;
const itemsOf = (pop, w) => Math.max(2, Math.round(pop.h / ((ITEM_H / SETTINGS_W1.h) * w.h)));

/** the window's bottom-right corner, inside the settings window and outside its panels: the pointer is parked there before a picture */
const parkOf = (w) => ({ x: w.x + w.w - 4, y: w.y + w.h - 4 });

async function autosave(g, s, save, notes, results) {
  await goTab(g, 'File');
  const fb = await panelOnPage(g, 'File', 'Backup', s);
  if (!fb) { notes.push('Autosave: no Backup panel on File: 未測定'); return; }
  const R = fb.panel.rect;
  const sx = fb.w.w / SETTINGS_W1.w;
  const sy = fb.w.h / SETTINGS_W1.h;
  const pic = await picture(g);
  const frames = framesIn(pic, inset(R, 3), backgroundOf(pic, inset(R, 3)), sx, sy);
  const box = frames[0] ?? null;
  if (!box) {
    notes.push('Autosave: no operation box (a frame) found in the Backup panel: 未測定; not pressed');
    results.autosave = { box: null, frames: 0 };
    return;
  }
  const dpr = dpr1Of(box, fb.w);
  const press = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  const pressAt = dpr1At(press.x, press.y, fb.w);
  await g.click(press.x, press.y);
  await sleep(900);
  const pops = await s.popups();
  const others = (await s.others()).length;
  const pop = onePopup(pops);
  await save('autosave-popup');
  const count = pop ? Math.round(pop.h / ((ITEM_H / SETTINGS_W1.h) * fb.w.h)) : null;
  const list = count !== null && count >= 2;
  notes.push(`Autosave box at DPR 1 offset ${dpr.dx},${dpr.dy} ${dpr.w}x${dpr.h} in the settings window (${frames.length} frames found, the topmost taken); press at DPR 1 offset ${pressAt.dx},${pressAt.dy}: popups ${pops.length}, other new windows ${others}${pop ? `, popup ${pop.w}x${pop.h} guest px` : ''}; ${list ? `a list of ${count} items` : 'no popup list of at least two items: 未測定 items'}`);
  results.autosave = { box: dpr, frames: frames.length, press: pressAt, popups: pops.length, others, popupHeight: list ? pop.h : null, items: list ? count : null };
  await s.escape();
  await sleep(400);
}

async function output(g, s, save, notes, results) {
  await goTab(g, 'Audio');
  const ao = await panelOnPage(g, 'Audio', /^Input \/ output/, s);
  if (!ao) { notes.push('Output device: no Input / output panel on Audio: 未測定'); return; }
  const A = ao.panel.rect;
  const W = ao.w;
  const park = parkOf(W);
  const band = { y0: Math.floor(inPanel(A, W, 0, OUTPUT_ROW.dy).y), y1: Math.ceil(inPanel(A, W, 0, OUTPUT_ROW.dy + OUTPUT_ROW.h).y) };
  const bandRect = { x: A.x, y: band.y0, w: A.w, h: band.y1 - band.y0 };
  const outPress = inPanel(A, W, OUTPUT_PRESS.dx, OUTPUT_PRESS.dy);
  const pressAt = dpr1At(outPress.x, outPress.y, W);
  const changedMin = Math.round(CHANGED_MIN_PX * (W.w / SETTINGS_W1.w) ** 2);
  const openOutput = async () => {
    await g.click(outPress.x, outPress.y);
    await sleep(900);
    return onePopup(await s.popups());
  };
  const settle = async (at) => {
    await goTab(g, 'Audio');
    await parkPointer(g, at, park);
    await sleep(400);
    return picture(g);
  };

  const first = await openOutput();
  await s.escape();
  await sleep(400);
  if (!first) { notes.push('Output device popup did not open (one popup): 未測定'); return; }
  const n = itemsOf(first, W);
  const pic0 = await settle(outPress);
  const h0 = regionHash(pic0, bandRect);
  const popAt = dpr1Of(first, W);
  await save('audio-io-before');
  notes.push(`Output device press at DPR 1 offset ${pressAt.dx},${pressAt.dy}; popup: ${n} items; popup at DPR 1 offset ${popAt.dx},${popAt.dy} ${popAt.w}x${popAt.h} in the settings window`);

  const sliders = [];
  for (let k = 0; k < n; k++) {
    const pop = await openOutput();
    if (!pop) { notes.push(`item ${k + 1}: popup did not open: 未測定`); break; }
    const at = itemPlace(pop, k, n);
    await g.click(at.x, at.y);
    await sleep(1000);
    const pk = await settle(at);
    const same = regionHash(pk, bandRect) === h0;
    const ch = changesIn(pic0, pk, A, band);
    const big = ch.clusters[0] ?? null;
    const r = big ? dpr1Of(big.box, W) : null;
    const shown = big !== null && big.n >= changedMin && isStrip(r);
    if (shown) sliders.push({ item: k + 1, dpr1: r, pixels: big.n });
    notes.push(`item ${k + 1}/${n}: output row ${same ? 'same as at the start' : 'changed'}; changed outside the row ${ch.n} px; largest area ${big ? `${big.n} px at DPR 1 offset ${r.dx},${r.dy} ${r.w}x${r.h}` : 'none'}; buffer strip ${shown ? 'shown' : 'not shown'}`);
    if (shown) await save(`slider-item-${k + 1}`);
  }

  let restored = null;
  let restoredDiff = null;
  for (let k = 0; k < n && restored === null; k++) {
    const pop = await openOutput();
    if (!pop) break;
    const at = itemPlace(pop, k, n);
    await g.click(at.x, at.y);
    await sleep(1200);
    const pr = await settle(at);
    const rest = changesIn(pic0, pr, A, band).n;
    if (regionHash(pr, bandRect) === h0 && rest < changedMin) {
      restored = k;
      restoredDiff = rest;
    }
  }
  await s.escape();
  await sleep(300);
  notes.push(restored === null
    ? 'Output device: no item brought the row back to the start with the rest of the panel within the noise limit: 未測定 (the device may be left changed)'
    : `Output device restored to item ${restored + 1}: the row is the same as at the start; the rest of the panel differs by ${restoredDiff} px (limit ${changedMin})`);
  notes.push(sliders.length
    ? sliders.map((x) => `item ${x.item}: Buffer length slider left dx ${x.dpr1.dx}, right dx ${x.dpr1.dx + x.dpr1.w}, y dy ${x.dpr1.dy}, ${x.dpr1.w}x${x.dpr1.h} (DPR 1 offsets in the settings window; ${x.pixels} px changed)`).join('; ')
    : `Buffer length slider: 未測定 (no item changed a strip-shaped area of at least ${changedMin} px below the row)`);
  results.output = {
    items: n,
    restoredItem: restored === null ? null : restored + 1,
    restoredDiff,
    sliders,
    press: pressAt,
    panel: { x: A.x, y: A.y, w: A.w, h: A.h },
    window: { w: W.w, h: W.h },
  };
}

async function measure(ctx, s) {
  const g = ctx.guest;
  const notes = [];
  const results = {};
  const save = async (name) => {
    if (!g.shots) return;
    fs.mkdirSync(g.shots, { recursive: true });
    await g.shot(path.join(g.shots, `${name}.png`)).catch(() => {});
  };
  const startState = await engineState(g);
  await autosave(g, s, save, notes, results);
  await output(g, s, save, notes, results);
  const end = await engineState(g);
  return { ok: startState === 'engine-idle' && end === 'engine-idle', engineState: end, notes, results };
}

export default defineScenario({
  id: 'settings/diag-value-controls-places',
  displays: ['4k-dpr1', '4k-dpr2'],
  ownPage: true,
  run(ctx) {
    return withSettings(ctx, (s) => measure(ctx, s));
  },
});
