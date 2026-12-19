// settings/diag-general-scroll-trace (Issue #2446): a diagnostic of the L-064 scroll (the settings-general-scroll gate's steps, not its judgement).
// F10, General, the wheel at the page centre: 6 notches down, then 10 notches up, each one notch at a time with the pointer parked outside and 1300 ms of settle.
// Each notch leaves one note: the pure black pixels (R, G and B all 0) of the General page, the pixels that differ from the top (before the scroll) inside the page
// with their bounding box, and the pixels that differ outside the page (the topbar's own numbers excluded, as in the gate). ok is only the engine's state at the end.
// Pixels are not judged here: where the picture breaks is read from the notes.
import { defineScenario } from '../../lib/scenario.mjs';
import { engineState, goTab, withSettings } from '../../lib/settings.mjs';
import { changedOutside, picture, settingsPageOf, SETTINGS, sleep, table, tops, topbarMeasuredRect } from '../regression/common.mjs';
import { parkPointer } from '../regression/r13-settings-general-scroll.mjs';

const DOWN_NOTCHES = 6;
const UP_NOTCHES = 10;
const SETTLE_MS = 1300;
const STEPS = DOWN_NOTCHES + UP_NOTCHES;

/** the pixels of a rectangle (clipped to the picture) for which hit(x, y) holds: their count and bounding box (guest px; null when none) */
function hitsIn(pic, r, hit) {
  const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(pic.w, Math.ceil(r.x + r.w)), y1 = Math.min(pic.h, Math.ceil(r.y + r.h));
  let n = 0, bx0 = Infinity, by0 = Infinity, bx1 = -1, by1 = -1;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (!hit(x, y)) continue;
      n++;
      bx0 = Math.min(bx0, x); by0 = Math.min(by0, y); bx1 = Math.max(bx1, x); by1 = Math.max(by1, y);
    }
  }
  return { n, box: n ? { x: bx0, y: by0, w: bx1 - bx0 + 1, h: by1 - by0 + 1 } : null };
}

const zeroIn = (pic, r) => hitsIn(pic, r, (x, y) => {
  const i = y * pic.stride + 4 * x;
  return pic.bytes[i] === 0 && pic.bytes[i + 1] === 0 && pic.bytes[i + 2] === 0;
});

const diffIn = (a, b, r) => hitsIn(a, r, (x, y) => {
  const i = y * a.stride + 4 * x, j = y * b.stride + 4 * x;
  return a.bytes[i] !== b.bytes[j] || a.bytes[i + 1] !== b.bytes[j + 1] || a.bytes[i + 2] !== b.bytes[j + 2];
});

const box = (b) => (b ? `(${b.x},${b.y}) ${b.w}x${b.h}` : 'none');

async function trace({ guest: g, log }) {
  const reached = await goTab(g, 'General');
  if (reached === null) return { ok: false, engineState: await engineState(g), notes: ['the General page was not reached'] };
  const t = await table(g);
  const st = tops(t).find((w) => w.cls === SETTINGS);
  const pg = st ? settingsPageOf(t, st) : null;
  if (!pg || pg.text !== 'General') {
    return { ok: false, engineState: await engineState(g), notes: [`the visible page is ${JSON.stringify(pg?.text ?? null)}, not General`] };
  }
  const page = { x: pg.ax, y: pg.ay, w: pg.w, h: pg.h };
  const wheelAt = { x: Math.round(page.x + page.w * 0.5), y: Math.round(page.y + page.h * 0.5) };
  const park = { x: st.ax + st.w - 4, y: st.ay + st.h - 4 };

  // two notches up at the top clamp first, as the gate does: the scroll box's own state is the same at the top before and after
  await g.wheel(wheelAt.x, wheelAt.y, 2, -120);
  await parkPointer(g, wheelAt, park);
  await sleep(800);
  const top = await picture(g);
  const excluded = topbarMeasuredRect(top.windows);
  const excludedRects = excluded ? [excluded] : [];
  const notes = [
    `setup: General page at guest (${page.x}, ${page.y}) ${page.w}x${page.h}; wheel (${wheelAt.x},${wheelAt.y}); park (${park.x},${park.y}); top: page zero ${zeroIn(top, page).n} px; topbar excluded ${box(excluded)}`,
  ];
  const steps = [];

  let index = 0;
  for (const [dir, count, delta] of [['down', DOWN_NOTCHES, 120], ['up', UP_NOTCHES, -120]]) {
    for (let n = 1; n <= count; n++) {
      index++;
      await g.wheel(wheelAt.x, wheelAt.y, 1, delta);
      await parkPointer(g, wheelAt, park);
      await sleep(SETTLE_MS);
      const pic = await picture(g);
      const inPage = zeroIn(pic, page);
      const diff = diffIn(top, pic, page);
      const outside = changedOutside(top, pic, page, excludedRects);
      const state = await engineState(g);
      const line = `step ${index}/${STEPS} ${dir} ${n}/${count}: page zero ${inPage.n} px ${box(inPage.box)}; diff vs top ${diff.n} px ${box(diff.box)}; outside page ${outside.n ? `diff ${outside.n} px ${box(outside.box)}` : 'no diff'}; engine ${state}`;
      notes.push(line);
      log(line);
      steps.push({ index, dir, n, zero: inPage.n, zeroBox: inPage.box, diff: diff.n, diffBox: diff.box, outside: outside.n, outsideBox: outside.box, engine: state });
    }
  }
  const end = await engineState(g);
  return { ok: end === 'engine-idle', engineState: end, notes, results: { page, wheelAt, park, excluded, steps } };
}

export default defineScenario({
  id: 'settings/diag-general-scroll-trace',
  displays: ['4k-dpr1'],
  run(ctx) {
    return withSettings(ctx, () => trace(ctx));
  },
});
