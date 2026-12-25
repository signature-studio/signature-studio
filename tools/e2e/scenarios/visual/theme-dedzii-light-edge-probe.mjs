// visual/theme-dedzii-light-edge-probe: a diagnosis, not a judgement (Issue #2423): ok is always true. The Settings window (F10) under the four light themes
// (Dedzii Light, Light pear, Light tangerine, PPRIIME Light) and under two controls (DEDZII, the dark sibling of Dedzii Light; PPRIIME Dark, the dark sibling of PPRIIME Light). No theme's edge is recorded as passing in the repository
// (the theme edges all carry expectFail 'new' or #2074), so the control's own sharp value in the notes shows whether it passes.
// Issue #3236: the same reading under the languages de and es (the default theme), with English (the start language) as the control; a language starts with ensure({ language }).
// The 12 luminances of the top side are in the notes, from the outside (index 0) to the inside (index 11): index 4-5 are the 2 device px above the top edge,
// index 6-9 the 4 device px below it. The frame of sideReading (index 4 to 9 that differ from both plateaus by more than 8) is written by index.
// After each run, the top-level windows (other than the Settings window) that cross the 6 device px above the top edge (index 0-5, over the window's width) are listed
// in drawing order (1 = bottom), with the owner line of that band (Issue #2570).
// After the Settings window is closed (Issue #2646), the top and left sides are read again from a new picture. An outer line (index 4-5) that is 8 or more darker
// than its plateau (index 0-3, median) after the close is owned by the desk or the composite; one that is dark only while the window is open is owned by the window.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { EDGE_MIN_CONTRAST, THEMES, currentDpr, edgeReadings, ensure, openWindow, sideProfile } from '../../lib/visual.mjs';

const TARGETS = [['dedzii-light', false], ['light-pear', false], ['light-tangerine', false], ['dedzii', true], ['ppriime-light', false], ['ppriime-dark', true]];
// Issue #3236: the languages de and es (the default theme), with English (the start language) as the control. English comes last, so the page is left in the start language.
const LANGUAGE_TARGETS = [['de', false], ['es', false], ['en', true]];
const themeName = (slug) => THEMES.find(([s]) => s === slug)[1];
const rounded = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) });
const roundProfile = (p) => (p ? p.map((v) => Math.round(v)) : null);
const median = (a) => { const s = [...a].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
const BAND_PX = 6;
const DARK_STEP = 8;
// the same value as EDGE_UNCHANGED_DELTA of lib/visual.mjs (not exported)
const UNCHANGED_DELTA = 1;

/** the outer band of a side: the BAND_PX device px outside the side, over the side's length */
function bandOf(side, r) {
  return side === 'top' ? { x: r.x, y: r.y - BAND_PX, w: r.w, h: BAND_PX } : { x: r.x - BAND_PX, y: r.y, w: BAND_PX, h: r.h };
}

function isSettings(x, w) {
  const r = w.rect;
  return x.cls === w.cls && ((w.lid != null && x.lid === w.lid) || (x.x === r.x && x.y === r.y && x.w === r.w && x.h === r.h));
}

/** the top-level windows other than the Settings window that cross the outer band of a side, in drawing order (1 = bottom); samples: the window covers the middle of the side */
function bandCrossers(wins, w, side = 'top') {
  const r = w.rect, b = bandOf(side, r);
  const mx = Math.round(r.x + r.w / 2), my = Math.round(r.y + r.h / 2);
  return wins
    .map((x, i) => ({ ...x, order: i + 1 }))
    .filter((x) => !isSettings(x, w) && x.x < b.x + b.w && x.x + x.w > b.x && x.y < b.y + b.h && x.y + x.h > b.y)
    .map((x) => ({ ...x, samples: side === 'top' ? x.x <= mx && mx < x.x + x.w : x.y <= my && my < x.y + x.h }));
}

/** the frame's indices as sideReading counts them: an outside pixel that stayed as it was before the window opened (when the inside changed) is not a frame */
function frameIndices(p, before) {
  const outer = median(p.slice(0, 4)), inner = median(p.slice(8, 12));
  const hasBefore = Array.isArray(before) && before.length === p.length && p.slice(6).some((v, k) => Math.abs(v - before[6 + k]) > UNCHANGED_DELTA);
  const out = [];
  for (let i = 4; i <= 9; i++) {
    if (hasBefore && i < 6 && Math.abs(p[i] - before[i]) <= UNCHANGED_DELTA) continue;
    if (Math.abs(p[i] - outer) > 8 && Math.abs(p[i] - inner) > 8) out.push(i);
  }
  return out;
}

function placement(idx) {
  if (idx.length === 0) return 'none (no index 4 to 9 differs from both plateaus)';
  if (idx.every((i) => i <= 5)) return 'outside the window (index 4-5: the 2 px above the top edge)';
  if (idx.every((i) => i >= 6)) return 'inside the window (index 6-9: the 4 px below the top edge)';
  return 'both outside (index 4-5) and inside (index 6-9)';
}

/** the outer line (index 4-5, the 2 device px outside the edge) against its plateau (index 0-3, median): dark when its darkest value is DARK_STEP or more below */
function outerLine(p) {
  if (!p) return null;
  // sideProfile's RGB weights have three decimal places. Keep that precision when comparing with the threshold.
  const samples = p.map((v) => Math.round(v * 1000));
  const outside = samples.slice(0, 4).sort((a, b) => a - b);
  const plateau = (outside[1] + outside[2]) / 2, darkest = Math.min(samples[4], samples[5]);
  const step = plateau - darkest;
  return { plateau: plateau / 1000, darkest: darkest / 1000, step: step / 1000, dark: step >= DARK_STEP * 1000 };
}

/** the owner of an outer line: the desk or the composite when it is dark after the close; the window when it is dark only while the window is open; else not judged */
function ownerOf(closed, open, settingsOpen) {
  if (!closed || settingsOpen) return '判定不能';
  if (closed.dark) return '所有者はデスクまたは合成（窓の外）';
  if (open?.dark) return '所有者は窓（scene 記述かゲストの面）';
  return '判定不能';
}

/** one measurement: `start` is the theme or the language the row is set to (ensure), then the Settings window is opened and closed.
 * The judgement reads the picture taken before the window opened as its base (as languageEdge does), so the numbers match the scenario that fails. */
async function measure(ctx, start) {
  const did = await ensure(ctx, start);
  const before = await picture(ctx.guest);
  const w = await openWindow(ctx.guest, 'tmidiform');
  let m, stillOpen;
  try {
    await sleep(1500);
    const pic = await picture(ctx.guest);
    const wins = await ctx.guest.windows();
    w.lid = wins.find((x) => isSettings(x, w))?.lid;
    // edgeReadings reads the base only when both pictures have the same size; frameIndices follows it so the indices match the judgement
    const sameSize = before.w === pic.w && before.h === pic.h;
    const raw = sideProfile(pic, w.rect, 'top');
    const left = sideProfile(pic, w.rect, 'left');
    const idx = raw ? frameIndices(raw, sameSize ? sideProfile(before, w.rect, 'top') : null) : [];
    const e = edgeReadings(pic, w.rect, before);
    m = {
      did, cls: w.cls, rect: rounded(w.rect), dpr: await currentDpr(ctx.guest),
      top: roundProfile(raw), reading: e.sides.top, frameIndices: idx, placement: raw ? placement(idx) : 'no outside to read',
      left: roundProfile(left), outerLines: { top: outerLine(raw), left: outerLine(left) },
      sides: e.sides, windows: wins.length, crossers: bandCrossers(wins, w),
    };
  } finally {
    stillOpen = await closeNew(ctx.guest, w.base);
  }
  await sleep(1500);
  const after = await picture(ctx.guest);
  const winsAfter = await ctx.guest.windows();
  const top = sideProfile(after, w.rect, 'top'), left = sideProfile(after, w.rect, 'left');
  m.closed = {
    stillOpen: stillOpen.length, windows: winsAfter.length,
    settingsOpen: winsAfter.some((x) => isSettings(x, w)),
    top: roundProfile(top), left: roundProfile(left), outerLines: { top: outerLine(top), left: outerLine(left) },
    crossers: { top: bandCrossers(winsAfter, w, 'top'), left: bandCrossers(winsAfter, w, 'left') },
  };
  return m;
}

/** the notes of one outer band of a side: the windows (other than the Settings window) that cross it, in drawing order, and the owner line (Issue #2570) */
function bandNotes(label, side, rect, crossers, total) {
  const b = bandOf(side, rect);
  const band = side === 'top' ? `${label} top outer band (y ${b.y} to ${b.y + b.h - 1})` : `${label} left outer band (x ${b.x} to ${b.x + b.w - 1})`;
  const at = side === 'top' ? `the sampled column x ${Math.round(rect.x + rect.w / 2)}` : `the sampled row y ${Math.round(rect.y + rect.h / 2)}`;
  const rows = crossers.length
    ? crossers.map((x) => `${band}: lid ${x.lid} ${x.cls} rect (x ${x.x}, y ${x.y}, w ${x.w}, h ${x.h}), drawn ${x.order} of ${total} (1 = bottom), covers ${at}: ${x.samples ? 'yes' : 'no'}`)
    : [`${band}: windows crossing it: なし`];
  const owner = crossers.length
    ? `別の窓が帯と重なる（${crossers.map((x) => `lid ${x.lid} ${x.cls}`).join('; ')}）`
    : '帯と重なる窓は無い（デスクまたは合成の背景）';
  return [...rows, `${label} ${side} outer band owner: ${owner}`];
}

/** the judgement line of one side: the owner, and the numbers it is judged by (after the close, and while the window is open) */
function ownerNote(label, side, closed, open, settingsOpen) {
  const fmt = (o) => (o ? `darkest ${o.darkest}, plateau ${o.plateau}, difference ${o.step}` : 'not read');
  return `${label} ${side} outer line owner (after close): ${ownerOf(closed, open, settingsOpen)} (after close: ${fmt(closed)}; open: ${fmt(open)}; dark when difference >= ${DARK_STEP})`;
}

function closedNotes(label, m) {
  const c = m.closed, tag = `${label} after close`;
  const profile = (side) => (c[side]
    ? `${tag} ${side} side, 12 luminances from the outside (index 0) to the inside (index 11): [${c[side].join(', ')}]`
    : `${tag} ${side} side: no outside to read (null profile)`);
  return [
    `${tag}: Settings window ${c.settingsOpen ? 'still open' : 'closed'}; new windows still open ${c.stillOpen} (at end of closeNew)`,
    profile('top'),
    profile('left'),
    ...bandNotes(tag, 'top', m.rect, c.crossers.top, c.windows),
    ...bandNotes(tag, 'left', m.rect, c.crossers.left, c.windows),
    ownerNote(label, 'top', c.outerLines.top, m.outerLines.top, c.settingsOpen),
    ownerNote(label, 'left', c.outerLines.left, m.outerLines.left, c.settingsOpen),
  ];
}

function notesOf(label, name, m) {
  const r = m.reading;
  return [
    `${label} (${name}): set ${m.did.join('; ')}; ${m.cls} ${JSON.stringify(m.rect)}; dpr ${m.dpr}`,
    m.top
      ? `${label} top side, 12 luminances from the outside (index 0) to the inside (index 11): [${m.top.join(', ')}]`
      : `${label} top side: no outside to read (null profile)`,
    r.measured
      ? `${label} top judgement: contrast ${r.contrast}, frame ${r.frame}, band ${r.band}, sharp ${r.sharp} (criteria: |contrast| >= ${EDGE_MIN_CONTRAST}, frame <= 2, band <= 2; base: the picture before the window opened)`
      : `${label} top judgement: not measured`,
    `${label} top frame at index ${m.frameIndices.join(', ') || '-'}: ${m.placement}`,
    ...bandNotes(label, 'top', m.rect, m.crossers, m.windows),
    ...closedNotes(label, m),
  ];
}

async function run(ctx) {
  const notes = [], rows = [];
  const targets = [
    ...TARGETS.map(([slug, control]) => ({ slug, control, name: themeName(slug), start: { theme: themeName(slug) } })),
    ...LANGUAGE_TARGETS.map(([code, control]) => ({ slug: code, control, name: `language ${code}`, start: { language: code } })),
  ];
  for (const { slug, control, name, start } of targets) {
    const label = control ? `control ${slug}` : slug;
    try {
      const m = await measure(ctx, start);
      rows.push({ name, slug, control, ...m });
      notes.push(...notesOf(label, name, m));
    } catch (err) {
      const message = String(err?.message ?? err);
      rows.push({ name, slug, control, error: message });
      notes.push(`${label} (${name}): not measured: ${message.slice(0, 300)}`);
    }
  }
  return { ok: true, engineState: (await ctx.guest.state().catch(() => null))?.state ?? null, notes, results: { rows } };
}

export default defineScenario({
  id: 'visual/theme-dedzii-light-edge-probe',
  covers: [],
  displays: ['4k-dpr1'],
  run,
});
