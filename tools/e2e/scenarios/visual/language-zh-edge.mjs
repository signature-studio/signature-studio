// visual/language-zh-edge: language zh: the Settings window's edges are sharp.
// The background contribution at index 5 was observed in the Default-theme DPR 1 run, not verified for zh. See docs/settings-language-edge-2823.md for the diagnostic and inventory blocker.
// results.profiles and results.beforeProfiles keep the 12 luminances of each side (outside to inside) after and before the window opens, so the top side of this language is shown in the run's output.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { edgeReadings, ensure, openWindow, sideProfile } from '../../lib/visual.mjs';

const DISPLAY_NOTE = 'display 4k-dpr1 only (the golden keys carry the ratio; the random display would change the keys in every run)';
const SIDES = ['left', 'right', 'top', 'bottom'];
const rounded = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) });
const edgeNote = (e) => Object.entries(e.sides).map(([s, r]) => (r.measured ? `${s} contrast ${r.contrast} frame ${r.frame} band ${r.band}` : `${s} no outside`)).join('; ');
const profilesOf = (pic, rect) => Object.fromEntries(SIDES.map((s) => [s, sideProfile(pic, rect, s)?.map((v) => Math.round(v)) ?? null]));

async function run(ctx) {
  const { guest } = ctx;
  const did = await ensure(ctx, { language: 'zh' });
  const before = await picture(guest);
  const w = await openWindow(guest, 'tmidiform');
  try {
    await sleep(1500);
    const pic = await picture(guest);
    const e = edgeReadings(pic, w.rect, before);
    return {
      ok: e.sharp === true,
      engineState: (await guest.state().catch(() => null))?.state ?? null,
      notes: [DISPLAY_NOTE, ...did.map((d) => `set ${d}`), `${w.cls} ${JSON.stringify(rounded(w.rect))}; ${edgeNote(e)}`],
      results: { edgeWidth: e.width, measuredSides: e.measured, sides: e.sides, language: 'zh', profiles: profilesOf(pic, w.rect), beforeProfiles: profilesOf(before, w.rect) },
    };
  } finally {
    await closeNew(guest, w.base);
  }
}

export default defineScenario({
  id: 'visual/language-zh-edge',
  covers: ['visual/edge/tmidiform'],
  displays: ['4k-dpr1'],
  expectFail: 'new',
  run,
});
