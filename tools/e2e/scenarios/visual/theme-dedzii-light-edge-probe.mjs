// visual/theme-dedzii-light-edge-probe: a diagnosis, not a judgement (Issue #2423): ok is always true. The Settings window (F10) under the three light themes
// (Dedzii Light, Light pear, Light tangerine) and under a control (DEDZII, the dark sibling of Dedzii Light). No theme's edge is recorded as passing in the repository
// (the theme edges all carry expectFail 'new' or #2074), so the control's own sharp value in the notes shows whether it passes.
// The 12 luminances of the top side are in the notes, from the outside (index 0) to the inside (index 11): index 4-5 are the 2 device px above the top edge,
// index 6-9 the 4 device px below it. The frame of sideReading (index 4 to 9 that differ from both plateaus by more than 8) is written by index.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { EDGE_MIN_CONTRAST, THEMES, currentDpr, edgeReadings, ensure, openWindow, sideProfile } from '../../lib/visual.mjs';

const TARGETS = [['dedzii-light', false], ['light-pear', false], ['light-tangerine', false], ['dedzii', true]];
const themeName = (slug) => THEMES.find(([s]) => s === slug)[1];
const rounded = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) });
const median = (a) => { const s = [...a].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };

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
    const raw = sideProfile(pic, w.rect, 'top');
    const idx = raw ? frameIndices(raw) : [];
    const e = edgeReadings(pic, w.rect);
    return {
      did, cls: w.cls, rect: rounded(w.rect), dpr: await currentDpr(ctx.guest),
      top: raw ? raw.map((v) => Math.round(v)) : null, reading: e.sides.top, frameIndices: idx, placement: raw ? placement(idx) : 'no outside to read',
      sides: e.sides,
    };
  } finally {
    await closeNew(ctx.guest, w.base);
  }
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
