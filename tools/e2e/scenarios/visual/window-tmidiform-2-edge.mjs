// visual/window-tmidiform-2-edge: the Settings window again (F11): its four edges are sharp (1 or 2 device px, contrast at least EDGE_MIN_CONTRAST).
// Frame source (Issue #2580, run of 2026-12-19 at DPR 1): the window's own frame is 2 device px inside its rect (app/src/engine/desk-gl.ts, FRAME_PX, mode 4). The third px that the reading counts at the top and left
// (sideProfile index 5, just outside the rect) has the same luminance before the window opens (results.outsideBefore) and with it open (results.along), so it is the background, not the window's drawing. The judgement reads it as frame (sideReading counts the 6 px at the edge). The judgement must change; the criteria are not changed here.
// The contrast is measured between the window face and the background behind it; a frame inside the edge does not change it. results.along holds 5 points per side from the same run.
// Run of 2026-12-20 on this HEAD (4k-dpr1): index 5 is the same before and with the window (top 54, left 40); the frame is 10 at indices 6 and 7 only with it (2 device px). The contrast term also fails (3 to 9 on the four sides; features/visual.tsv needs 20 or more), so a change of the frame reading alone does not pass.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { currentDpr, edgeReadings, ensure, openWindow, sideReading } from '../../lib/visual.mjs';

const SIDES = ['left', 'right', 'top', 'bottom'];
const ALONG = [0.1, 0.3, 0.5, 0.7, 0.9];
const rounded = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) });
const edgeNote = (e) => Object.entries(e.sides).map(([s, r]) => (r.measured ? `${s} contrast ${r.contrast} frame ${r.frame} band ${r.band}` : `${s} no outside`)).join('; ');
const result = async (ctx, ok, notes, results) => ({ ok: ok === true, engineState: (await ctx.guest.state().catch(() => null))?.state ?? null, notes, results });
const lumAt = (pic, x, y) => { const i = y * pic.stride + 4 * x; return 0.299 * pic.bytes[i] + 0.587 * pic.bytes[i + 1] + 0.114 * pic.bytes[i + 2]; };

// the 12 luminances across a side at t (0..1 along it), from the outside (index 0) to the inside (index 11); the same reading as sideProfile (lib/visual.mjs) at t = 0.5.
// A copy, because lib/ is a locked path (the points along a side are not in lib/visual.mjs).
function sideAt(pic, rect, side, t) {
  const vert = side === 'left' || side === 'right';
  const a = Math.round(vert ? rect.y + t * rect.h : rect.x + t * rect.w);
  const E = { left: rect.x, right: rect.x + rect.w, top: rect.y, bottom: rect.y + rect.h }[side];
  const forward = side === 'left' || side === 'top';
  const pts = Array.from({ length: 12 }, (_, i) => {
    const d = forward ? E - 6 + i : E + 5 - i;
    return vert ? [d, a] : [a, d];
  });
  if (pts.some(([x, y]) => x < 0 || y < 0 || x >= pic.w || y >= pic.h)) return null;
  return pts.map(([x, y]) => lumAt(pic, x, y));
}

async function run(ctx) {
  const { guest } = ctx;
  const did = await ensure(ctx);
  const before = await picture(guest);
  const w = await openWindow(guest, 'tmidiform-2');
  try {
    await sleep(1500);
    const pic = await picture(guest);
    const e = edgeReadings(pic, w.rect, before);
    const lums = (p) => (p ? p.map((v) => Math.round(v)) : null);
    const along = Object.fromEntries(SIDES.map((s) => [s, ALONG.map((t) => lums(sideAt(pic, w.rect, s, t)))]));
    const outsideBefore = Object.fromEntries(['top', 'left'].map((s) => [s, ALONG.map((t) => lums(sideAt(before, w.rect, s, t)))]));
    const framesAlong = SIDES.map((s) => `${s} ${along[s].map((p) => (p ? sideReading(p).frame : 'null')).join('/')}`).join('; ');
    const pixel = (name) => `${name} ${outsideBefore[name].map((p) => (p ? p[5] : 'null')).join('/')} -> ${along[name].map((p) => (p ? p[5] : 'null')).join('/')}`;
    const gap = e.measured < 2 ? ['the window fills the picture: its sides have no outside to read against, so this method cannot judge its edges'] : [];
    return await result(ctx, e.sharp, [...did.map((d) => `set ${d}`), `${w.cls} ${JSON.stringify(rounded(w.rect))}; ${edgeNote(e)}`, `frames along the side (5 points): ${framesAlong}`, `pixel just outside the top and left (index 5, 5 points) before the window opens -> with it: ${pixel('top')}; ${pixel('left')}`, ...gap], {
      edgeWidth: e.width, measuredSides: e.measured, sides: e.sides, along, outsideBefore, dpr: await currentDpr(guest), window: w.cls,
    });
  } finally {
    await closeNew(guest, w.base);
  }
}

export default defineScenario({
  id: 'visual/window-tmidiform-2-edge',
  covers: ['visual/edge/tmidiform-2'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  run,
});
