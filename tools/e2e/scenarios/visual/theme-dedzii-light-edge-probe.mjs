// visual/theme-dedzii-light-edge-probe: a diagnosis, not a judgement (Issue #2423): ok is always true. The Settings window (F10) under the three light themes
// (Dedzii Light, Light pear, Light tangerine) and under a control (DEDZII, the dark sibling of Dedzii Light). No theme's edge is recorded as passing in the repository
// (the theme edges all carry expectFail 'new' or #2074), so the control's own sharp value in the notes shows whether it passes.
// The 12 luminances of the top side are in the notes, from the outside (index 0) to the inside (index 11): index 4-5 are the 2 device px above the top edge,
// index 6-9 the 4 device px below it. The frame of sideReading (index 4 to 9 that differ from both plateaus by more than 8) is written by index.
// After each run, the top-level windows (other than the Settings window) that cross the 6 device px above the top edge (index 0-5, over the window's width) are listed
// in drawing order (1 = bottom), with the owner line of that band (Issue #2570).
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { EDGE_MIN_CONTRAST, THEMES, currentDpr, edgeReadings, ensure, openWindow, sideProfile } from '../../lib/visual.mjs';

const TARGETS = [['dedzii-light', false], ['light-pear', false], ['light-tangerine', false], ['dedzii', true]];
const themeName = (slug) => THEMES.find(([s]) => s === slug)[1];
const rounded = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) });
const median = (a) => { const s = [...a].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
const BAND_PX = 6;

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
  if (idx.every((i) => i <= 5)) return 'outside the window (index 4-5: the 2 px above the top edge)';
  if (idx.every((i) => i >= 6)) return 'inside the window (index 6-9: the 4 px below the top edge)';
  return 'both outside (index 4-5) and inside (index 6-9)';
}

async function measure(ctx, theme) {
  const did = await ensure(ctx, { theme });
  const w = await openWindow(ctx.guest, 'tmidiform');
  try {
    await sleep(1500);
    const pic = await picture(ctx.guest);
    const wins = await ctx.guest.windows();
    const raw = sideProfile(pic, w.rect, 'top');
    const idx = raw ? frameIndices(raw) : [];
    const e = edgeReadings(pic, w.rect);
    return {
      did, cls: w.cls, rect: rounded(w.rect), dpr: await currentDpr(ctx.guest),
      top: raw ? raw.map((v) => Math.round(v)) : null, reading: e.sides.top, frameIndices: idx, placement: raw ? placement(idx) : 'no outside to read',
      sides: e.sides, windows: wins.length, crossers: bandCrossers(wins, w),
    };
  } finally {
    await closeNew(ctx.guest, w.base);
  }
}

function bandNotes(label, m) {
  const band = `${label} top outer band (y ${m.rect.y - BAND_PX} to ${m.rect.y - 1})`;
  const rows = m.crossers.length
    ? m.crossers.map((x) => `${band}: lid ${x.lid} ${x.cls} rect (x ${x.x}, y ${x.y}, w ${x.w}, h ${x.h}), drawn ${x.order} of ${m.windows} (1 = bottom), covers the sampled column x ${Math.round(m.rect.x + m.rect.w / 2)}: ${x.samples ? 'yes' : 'no'}`)
    : [`${band}: windows crossing it: なし`];
  const owner = m.crossers.length
    ? `別の窓が帯と重なる（${m.crossers.map((x) => `lid ${x.lid} ${x.cls}`).join('; ')}）`
    : '帯と重なる窓は無い（デスクまたは合成の背景）';
  return [...rows, `${label} top outer band owner: ${owner}`];
}

function notesOf(label, name, m) {
  const r = m.reading;
  return [
    `${label} (${name}): set ${m.did.join('; ')}; ${m.cls} ${JSON.stringify(m.rect)}; dpr ${m.dpr}`,
    m.top
      ? `${label} top side, 12 luminances from the outside (index 0) to the inside (index 11): [${m.top.join(', ')}]`
      : `${label} top side: no outside to read (null profile)`,
    r.measured
      ? `${label} top judgement: contrast ${r.contrast}, frame ${r.frame}, band ${r.band}, sharp ${r.sharp} (criteria: |contrast| >= ${EDGE_MIN_CONTRAST}, frame <= 2, band <= 2)`
      : `${label} top judgement: not measured`,
    `${label} top frame at index ${m.frameIndices.join(', ') || '-'}: ${m.placement}`,
    ...bandNotes(label, m),
  ];
}

async function run(ctx) {
  const notes = [], themes = [];
  for (const [slug, control] of TARGETS) {
    const name = themeName(slug);
    const label = control ? `control ${slug}` : slug;
    try {
      const m = await measure(ctx, name);
      themes.push({ theme: name, slug, control, ...m });
      notes.push(...notesOf(label, name, m));
    } catch (err) {
      const message = String(err?.message ?? err);
      themes.push({ theme: name, slug, control, error: message });
      notes.push(`${label} (${name}): not measured: ${message.slice(0, 300)}`);
    }
  }
  return { ok: true, engineState: (await ctx.guest.state().catch(() => null))?.state ?? null, notes, results: { themes } };
}

export default defineScenario({
  id: 'visual/theme-dedzii-light-edge-probe',
  covers: [],
  displays: ['4k-dpr1'],
  run,
});
