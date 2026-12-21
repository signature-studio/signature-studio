// visual/language-es-edge: language es: the Settings window's edges are sharp.
// Issue #2824: the window face and background must differ by 20 or more (tools/e2e/features/visual.tsv visual/edge/tmidiform). See docs/settings-edge-2824.md.
// The 12 luminances of each side are kept in results.profiles (before and after opening the window, outside to inside), so that a uniform line and a gradient can be told apart from the run's output (Issue #2347).
// When de and es pass, update the locked T-08 inventory in tools/e2e/test/judge-visual.test.mjs together with removing both marks.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { edgeReadings, ensure, openWindow, sideProfile } from '../../lib/visual.mjs';

const SIDES = ['left', 'right', 'top', 'bottom'];
const rounded = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) });
const edgeNote = (e) => Object.entries(e.sides).map(([s, r]) => (r.measured ? `${s} contrast ${r.contrast} frame ${r.frame} band ${r.band}` : `${s} no outside`)).join('; ');
const profilesOf = (pic, rect) => Object.fromEntries(SIDES.map((s) => [s, sideProfile(pic, rect, s)?.map((v) => Math.round(v)) ?? null]));
const result = async (ctx, ok, notes, results) => ({ ok: ok === true, engineState: (await ctx.guest.state().catch(() => null))?.state ?? null, notes, results });

async function run(ctx) {
  const { guest } = ctx;
  const did = await ensure(ctx, { language: 'es' });
  const before = await picture(guest);
  const w = await openWindow(guest, 'tmidiform');
  try {
    await sleep(1500);
    const pic = await picture(guest);
    const e = edgeReadings(pic, w.rect, before);
    return await result(ctx, e.measured === SIDES.length && e.sharp, [...did.map((d) => `set ${d}`), `${w.cls} ${JSON.stringify(rounded(w.rect))}; ${edgeNote(e)}`], {
      edgeWidth: e.width, measuredSides: e.measured, sides: e.sides, language: 'es', profiles: profilesOf(pic, w.rect), profilesBefore: profilesOf(before, w.rect),
    });
  } finally {
    await closeNew(guest, w.base);
  }
}

export default defineScenario({
  id: 'visual/language-es-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  run,
});
