// Sample the TMIDIForm top edge without making sharpness an acceptance condition.
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { DEFAULT_THEME, THEMES, ensure, openWindow, sideProfile, sideReading } from '../../lib/visual.mjs';

const themeNames = new Map(THEMES);
const themes = ['ultra-green', 'sytrus', 'ppriime-light'].map((slug) => themeNames.get(slug));
const upperMedian = (values) => values.sort((a, b) => a - b)[2];
const rounded = (value) => Number(value.toFixed(3));

function readColumn(pic, rect, x) {
  // sideProfile samples the midpoint; move the sampling rectangle horizontally only.
  const luminance = sideProfile(pic, { ...rect, x: x - rect.w / 2 }, 'top');
  if (!luminance?.every(Number.isFinite)) return { x, measured: false };
  const rgb = luminance.map((_, i) => {
    const offset = (rect.y - 6 + i) * pic.stride + 4 * x;
    return Array.from(pic.bytes.subarray(offset, offset + 3));
  });
  const { frame } = sideReading(luminance);
  const outer = upperMedian(luminance.slice(0, 4));
  const inner = upperMedian(luminance.slice(8, 12));
  const frameRows = [];
  // Keep both plateaus fixed and feed the reader one candidate at a time at index 6.
  // This identifies the counted rows using the same threshold as the aggregate reading.
  for (let i = 4; i <= 9; i++) {
    if (sideReading([outer, outer, outer, outer, outer, outer, luminance[i], inner, inner, inner, inner, inner]).frame) {
      const dy = i - 6;
      frameRows.push({ y: rect.y + dy, dy, side: dy < 0 ? 'outside' : 'inside' });
    }
  }
  return { x, measured: true, luminance, rgb, frame, frameRows };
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
  const { rect, base } = await openWindow(guest, 'tmidiform');
  try {
    await sleep(1500);
    const pic = await picture(guest);
    const columns = [0.25, 0.5, 0.75].map((fraction) => readColumn(pic, rect, Math.round(rect.x + rect.w * fraction)));
    return { theme, rect, columns, frameRgbAcrossX: compareRgb(columns) };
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
