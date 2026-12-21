// visual/diag-tmidiform-top-frame-frac-dpr: diagnostic only (#2681, #2831).
// Use the same before/after capture and edgeReadings as dprEdge. Record all four profiles to distinguish
// low plateau contrast from a wide frame or blur, the frame indices of each profile after opening and their placement (as #2681 recorded them),
// and list windows crossing the outer band of the top side.
// The ratios are measurement inputs (L-053), not a product magnification table.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { dprKey, edgeReadings, ensure, openWindow, restoreDpr, setDpr, sideProfile } from '../../lib/visual.mjs';

const RATIOS = [1.25, 1.5, 1.75, 2.06, 2.07];
const BAND_PX = 6;
const median = (a) => { const s = [...a].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
const rounded = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) });

/** the top-level windows other than the Settings window that cross the band (the BAND_PX device px above its top edge, over its width), in drawing order (1 = bottom) */
function bandCrossers(wins, w) {
  const r = w.rect, mx = Math.round(r.x + r.w / 2);
  const isSettings = (x) => x.cls === w.cls && x.x === r.x && x.y === r.y && x.w === r.w && x.h === r.h;
  return wins
    .map((x, i) => ({ ...x, order: i + 1 }))
    .filter((x) => !isSettings(x) && x.x < r.x + r.w && x.x + x.w > r.x && x.y < r.y && x.y + x.h > r.y - BAND_PX)
    .map((x) => ({ ...x, samples: x.x <= mx && mx < x.x + x.w }));
}

function frameIndices(p) {
  const outer = median(p.slice(0, 4)), inner = median(p.slice(8, 12));
  const out = [];
  for (let i = 4; i <= 9; i++) if (Math.abs(p[i] - outer) > 8 && Math.abs(p[i] - inner) > 8) out.push(i);
  return out;
}

function placement(idx) {
  if (idx.length === 0) return 'none (no index 4 to 9 differs from both plateaus)';
  if (idx.every((i) => i <= 5)) return 'outside the window (index 4-5: the 2 px before the edge)';
  if (idx.every((i) => i >= 6)) return 'inside the window (index 6-9: the 4 px after the edge)';
  return 'both outside (index 4-5) and inside (index 6-9)';
}

async function measure(ctx, value) {
  const { guest } = ctx;
  const got = await setDpr(ctx, value);
  const before = await picture(guest);
  const w = await openWindow(guest, 'tmidiform');
  try {
    await sleep(1500);
    const pic = await picture(guest);
    const wins = await guest.windows();
    const e = edgeReadings(pic, w.rect, before);
    const sameSize = before.w === pic.w && before.h === pic.h;
    const sides = Object.fromEntries(Object.entries(e.sides).map(([side, reading]) => {
      const open = sideProfile(pic, w.rect, side);
      const frames = open ? frameIndices(open) : [];
      return [side, {
        before: sameSize ? sideProfile(before, w.rect, side) : null,
        open,
        outer: open && median(open.slice(0, 4)),
        inner: open && median(open.slice(8, 12)),
        frames,
        where: open ? placement(frames) : null,
        reading,
      }];
    }));
    return {
      asked: value, dpr: dprKey(got), cls: w.cls, rect: rounded(w.rect), column: Math.round(w.rect.x + w.rect.w / 2),
      measured: e.measured, sharp: e.sharp, sides, windows: wins.length, crossers: bandCrossers(wins, w),
    };
  } finally {
    await closeNew(guest, w.base);
  }
}

function notesOf(m) {
  const band = `y ${m.rect.y - BAND_PX} to ${m.rect.y - 1}`;
  const crossing = m.crossers.length
    ? m.crossers.map((x) => `lid ${x.lid} ${x.cls} rect (x ${x.x}, y ${x.y}, w ${x.w}, h ${x.h}), drawn ${x.order} of ${m.windows} (1 = bottom), covers column x ${m.column}: ${x.samples ? 'yes' : 'no'}`).join('; ')
    : 'none';
  const profile = (p) => p ? `[${p.map(Math.round).join(', ')}]` : 'unavailable';
  const lines = Object.entries(m.sides).map(([side, { before, open, outer, inner, frames, where, reading: r }]) =>
    r.measured
      ? `${side}: before ${profile(before)}; open ${profile(open)}; outer ${Math.round(outer)}, inner ${Math.round(inner)}, contrast ${r.contrast}, frame ${r.frame}, band ${r.band}, sharp ${r.sharp}; frame at index ${frames.join(', ') || '-'}: ${where}`
      : `${side}: not measured (profile outside picture)`);
  return [
    `ratio ${m.dpr} (asked ${m.asked}); ${m.cls} ${JSON.stringify(m.rect)}; ${m.measured}/4 measured, sharp ${m.sharp}; profiles run from outside to inside`,
    ...lines,
    `windows crossing the top outer band (${band}): ${crossing}`,
  ];
}

async function run(ctx) {
  const did = await ensure(ctx);
  const ratios = [], notes = [];
  try {
    for (const value of RATIOS) {
      try {
        const m = await measure(ctx, value);
        ratios.push(m);
        notes.push(...notesOf(m));
      } catch (err) {
        const message = String(err?.message ?? err);
        ratios.push({ asked: value, error: message });
        notes.push(`ratio ${value}: not measured: ${message.slice(0, 300)}`);
      }
    }
  } finally {
    await restoreDpr(ctx);
  }
  return { ok: true, notes, results: { did, ratios } };
}

export default defineScenario({
  id: 'visual/diag-tmidiform-top-frame-frac-dpr',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  run,
});
