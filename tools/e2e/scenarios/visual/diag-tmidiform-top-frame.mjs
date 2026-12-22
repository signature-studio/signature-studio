// Sample the TMIDIForm top edge without making sharpness an acceptance condition.
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { DEFAULT_THEME, THEMES, edgeReadings, ensure, openWindow, sideProfile, sideReading } from '../../lib/visual.mjs';

const themeNames = new Map(THEMES);
const themes = ['ultra-green', 'sytrus', 'ppriime-light'].map((slug) => themeNames.get(slug));
const upperMedian = (values) => values.sort((a, b) => a - b)[2];
const rounded = (value) => Number(value.toFixed(3));

// The reader's frame test for one row, fed at index 6 between the two plateaus (the same threshold as the aggregate reading).
const countsAsFrame = (outer, inner, value) =>
  sideReading([outer, outer, outer, outer, outer, outer, value, inner, inner, inner, inner, inner]).frame > 0;

// An outside row (index < 6) is excluded by the reader when it matches the before image. Changing only that row in the before image
// to the opposite brightness (a hypothetical value, not a measured one) raises the frame count exactly when the real before image hid the row.
function hiddenByBefore(luminance, beforeLuminance, i, reading) {
  const changedBefore = beforeLuminance.slice();
  changedBefore[i] = luminance[i] < 128 ? 255 : 0;
  return sideReading(luminance, changedBefore).frame > reading.frame;
}

function readColumn(pic, before, rect, x) {
  // sideProfile samples the midpoint; move the sampling rectangle horizontally only.
  const sampleRect = { ...rect, x: x - rect.w / 2 };
  const luminance = sideProfile(pic, sampleRect, 'top');
  const beforeLuminance = before.w === pic.w && before.h === pic.h ? sideProfile(before, sampleRect, 'top') : null;
  if (!luminance?.every(Number.isFinite) || !beforeLuminance?.every(Number.isFinite)) return { x, measured: false };
  const rgb = luminance.map((_, i) => {
    const offset = (rect.y - 6 + i) * pic.stride + 4 * x;
    return Array.from(pic.bytes.subarray(offset, offset + 3));
  });
  const reading = sideReading(luminance, beforeLuminance);
  const outer = upperMedian(luminance.slice(0, 4));
  const inner = upperMedian(luminance.slice(8, 12));
  const frameRows = [];
  const excludedByEstimate = [];
  for (let i = 4; i <= 9; i++) {
    if (!countsAsFrame(outer, inner, luminance[i])) continue;
    const dy = i - 6;
    if (i < 6 && hiddenByBefore(luminance, beforeLuminance, i, reading)) {
      excludedByEstimate.push(dy);
      continue;
    }
    frameRows.push({ y: rect.y + dy, dy, side: dy < 0 ? 'outside' : 'inside' });
  }
  return { x, measured: true, luminance, beforeLuminance, rgb, ...reading, frameRows, excludedByEstimate };
}

function compareRgb(columns) {
  if (!columns.every((c) => c.measured)) return null;
  const rows = [...new Set(columns.flatMap((c) => c.frameRows.map((r) => r.dy)))].sort((a, b) => a - b);
  return rows.map((dy) => {
    const frameAt = columns.map((c) => c.frameRows.some((r) => r.dy === dy));
    const [left, ...rest] = columns.map((c) => c.rgb[dy + 6]);
    return { dy, frameAt, rgbMatches: rest.every((rgb) => rgb.every((channel, i) => channel === left[i])) };
  });
}

async function measure(ctx, theme) {
  const { guest } = ctx;
  await ensure(ctx, { theme });
  const before = await picture(guest);
  const { rect, base } = await openWindow(guest, 'tmidiform');
  try {
    await sleep(1500);
    const pic = await picture(guest);
    const columns = [0.25, 0.5, 0.75].map((fraction) => readColumn(pic, before, rect, Math.round(rect.x + rect.w * fraction)));
    return { theme, rect, edge: edgeReadings(pic, rect, before), columns, frameRgbAcrossX: compareRgb(columns) };
  } finally {
    await closeNew(guest, base);
  }
}

export default defineScenario({
  id: 'visual/diag-tmidiform-top-frame',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run(ctx) {
    const readings = [];
    for (const theme of [...themes, DEFAULT_THEME]) readings.push(await measure(ctx, theme));
    const baseline = readings.at(-1);
    const notes = readings.map((reading) => JSON.stringify({
      ...reading,
      columns: reading.columns.map((c, i) => {
        if (!c.measured) return c;
        const ref = baseline.columns[i];
        return {
          ...c,
          luminance: c.luminance.map(rounded),
          beforeLuminance: c.beforeLuminance.map(rounded),
          ...(reading !== baseline && { deltaFromDefault: ref.measured ? {
            luminance: c.luminance.map((value, j) => rounded(value - ref.luminance[j])),
            frame: c.frame - ref.frame,
          } : null }),
        };
      }),
    }));
    return { ok: readings.every((r) => r.columns.every((c) => c.measured)), notes };
  },
});
