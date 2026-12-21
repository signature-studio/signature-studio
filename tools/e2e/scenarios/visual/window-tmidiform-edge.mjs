// visual/window-tmidiform-edge: the Settings window (F10): its four edges are sharp and 2 device px wide at most.
// Known (Issue #1496 run, 2026-11-26): the window's top side reads a 3 device px frame (the criterion is 1 or 2); whether the product draws it or the reading counts a gradient is not checked yet.
// The 12 luminances of each side are kept in results.profiles (outside to inside), so that a uniform line and a gradient can be told apart from the run's output (Issue #2347).
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { currentDpr, edgeReadings, ensure, openWindow, sideProfile } from '../../lib/visual.mjs';

const SIDES = ['left', 'right', 'top', 'bottom'];
const rounded = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) });
const edgeNote = (e) => Object.entries(e.sides).map(([s, r]) => (r.measured ? `${s} contrast ${r.contrast} frame ${r.frame} band ${r.band}` : `${s} no outside`)).join('; ');
const result = async (ctx, ok, notes, results) => ({ ok: ok === true, engineState: (await ctx.guest.state().catch(() => null))?.state ?? null, notes, results });

async function run(ctx) {
  const { guest } = ctx;
  const did = await ensure(ctx);
  const before = await picture(guest);
  const w = await openWindow(guest, 'tmidiform');
  try {
    await sleep(1500);
    const pic = await picture(guest);
    const e = edgeReadings(pic, w.rect, before);
    const profiles = {};
    for (const s of SIDES) profiles[s] = sideProfile(pic, w.rect, s)?.map((v) => Math.round(v)) ?? null;
    const top = profiles.top ? `top profile [${profiles.top.join(', ')}]` : 'top profile null (no outside)';
    const gap = e.measured < 2 ? ['the window fills the picture: its sides have no outside to read against, so this method cannot judge its edges'] : [];
    return await result(ctx, e.sharp, [...did.map((d) => `set ${d}`), `${w.cls} ${JSON.stringify(rounded(w.rect))}; ${edgeNote(e)}`, top, ...gap], {
      edgeWidth: e.width, measuredSides: e.measured, sides: e.sides, profiles, dpr: await currentDpr(guest), window: w.cls,
    });
  } finally {
    await closeNew(guest, w.base);
  }
}

export default defineScenario({
  id: 'visual/window-tmidiform-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  run,
});
