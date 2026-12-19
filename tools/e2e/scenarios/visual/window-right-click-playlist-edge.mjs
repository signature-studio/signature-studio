// visual/window-right-click-playlist-edge: the drop-down of the Playlist (right-click on the playlist): its four edges are sharp and 2 device px wide at most.
// Known (Issue #2388): the edges are not yet sharp by this criterion. The readings of the run are in the notes (contrast, frame, band per side) and the 12 luminances of each side in results.profiles (outside to inside).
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
  const w = await openWindow(guest, 'right-click-playlist');
  try {
    await sleep(1500);
    const pic = await picture(guest);
    const e = edgeReadings(pic, w.rect);
    const profiles = {};
    for (const s of SIDES) profiles[s] = sideProfile(pic, w.rect, s)?.map((v) => Math.round(v)) ?? null;
    const top = profiles.top ? `top profile [${profiles.top.join(', ')}]` : 'top profile null (no outside)';
    const fills = w.rect.x <= 0 && w.rect.y <= 0 && w.rect.x + w.rect.w >= pic.w && w.rect.y + w.rect.h >= pic.h;
    const gap = e.measured < 2 ? [fills ? 'the window fills the picture: its sides have no outside to read against, so this method cannot judge its edges' : `only ${e.measured} side(s) have an outside in the picture: this method cannot judge the edges`] : [];
    return await result(ctx, e.sharp, [...did.map((d) => `set ${d}`), `${w.cls} ${JSON.stringify(rounded(w.rect))}; ${edgeNote(e)}`, top, ...gap], {
      edgeWidth: e.width, measuredSides: e.measured, sides: e.sides, profiles, dpr: await currentDpr(guest), window: w.cls,
    });
  } finally {
    await closeNew(guest, w.base);
  }
}

export default defineScenario({
  id: 'visual/window-right-click-playlist-edge',
  covers: ['visual/edge/right-click-playlist'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  run,
});
