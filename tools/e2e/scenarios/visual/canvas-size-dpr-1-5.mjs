// visual/canvas-size-dpr-1-5: device pixel ratio 1.5 (set by the page's emulation, then put back): once the page has settled, the drawing canvas's pixels are its CSS size times 1.5, within 1 px in each direction.
import { defineScenario } from '../../lib/scenario.mjs';
import { deskInfo } from '../../lib/page.mjs';
import { dprKey, ensure, restoreDpr, setDpr } from '../../lib/visual.mjs';

const RATIO = 1.5;
const TOLERANCE = 1;

async function canvasOf(page) {
  const d = await deskInfo(page);
  return d.canvas ? { canvas: [d.canvas.w, d.canvas.h], css: [d.canvas.cssW, d.canvas.cssH] } : null;
}

function fitsRatio(c, ratio) {
  if (c === null) return { ok: false, want: null, diff: null };
  const want = c.css.map((v) => v * ratio);
  const diff = c.canvas.map((v, i) => v - want[i]);
  return { ok: diff.every((d) => Math.abs(d) <= TOLERANCE), want, diff };
}

async function dprCanvasSize(ctx) {
  const { guest, page } = ctx;
  const did = await ensure(ctx);
  try {
    const got = await setDpr(ctx, RATIO);
    const settled = await guest.waitFor(async () => (fitsRatio(await canvasOf(page), RATIO).ok ? true : null), 20000, 'the canvas size');
    const c = await canvasOf(page);
    const f = fitsRatio(c, RATIO);
    const set = Math.abs(got - RATIO) < 0.01;
    const note = c
      ? `canvas ${c.canvas.join('x')} px, CSS ${c.css.map((v) => v.toFixed(2)).join('x')} x ${RATIO} = ${f.want.map((v) => v.toFixed(2)).join('x')}, off by ${f.diff.map((v) => v.toFixed(2)).join(',')}`
      : 'no drawing canvas';
    return {
      ok: set && f.ok,
      engineState: (await guest.state().catch(() => null))?.state ?? null,
      notes: [...did.map((d) => `set ${d}`), `ratio ${dprKey(got)} (asked ${RATIO})`, note, `settled ${settled === true}`],
      results: { canvas: c?.canvas ?? null, css: c?.css ?? null, want: f.want, diff: f.diff, settled: settled === true, dpr: dprKey(got), asked: RATIO },
    };
  } finally {
    await restoreDpr(ctx);
  }
}

export default defineScenario({
  id: 'visual/canvas-size-dpr-1-5',
  covers: ['visual/canvas/size-dpr-1-5'],
  displays: ['4k-dpr1'],
  expectFail: null,
  run: dprCanvasSize,
});
