import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { edgeReadings, ensure, openWindow, sideProfile } from '../../lib/visual.mjs';

const SIDES = ['left', 'right', 'top', 'bottom'];
const profilesOf = (pic, rect) => Object.fromEntries(SIDES.map((s) => [s, sideProfile(pic, rect, s)?.map((v) => Math.round(v)) ?? null]));

// The judgement is edgeReadings(...).sharp, the same as languageEdge in tools/e2e/lib/visual.mjs (a locked path).
// Its steps are copied to add results.profiles, so change both together. The notes omit the DISPLAY_NOTE that
// visual.mjs result() prepends. The profiles (rounded, for the report only) are each side's luminance
// before the window opens (beforeProfiles) and after it opens (profiles).
export async function languageEdgeWithProfiles(ctx, language) {
  const { guest } = ctx;
  const did = await ensure(ctx, { language });
  const before = await picture(guest);
  const { rect, cls, base } = await openWindow(guest, 'tmidiform');
  try {
    await sleep(1500);
    const pic = await picture(guest);
    const e = edgeReadings(pic, rect, before);
    const rounded = Object.fromEntries(Object.entries(rect).map(([key, value]) => [key, Math.round(value)]));
    const sides = Object.entries(e.sides).map(([s, r]) => (r.measured ? `${s} contrast ${r.contrast} frame ${r.frame} band ${r.band}` : `${s} no outside`));
    return {
      ok: e.sharp === true,
      engineState: (await guest.state().catch(() => null))?.state ?? null,
      notes: [...did.map((d) => `set ${d}`), `${cls} ${JSON.stringify(rounded)}; ${sides.join('; ')}`],
      results: {
        edgeWidth: e.width, measuredSides: e.measured, sides: e.sides, language,
        profiles: profilesOf(pic, rect), beforeProfiles: profilesOf(before, rect),
      },
    };
  } finally {
    await closeNew(guest, base);
  }
}
