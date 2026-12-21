// Compare the TMIDIForm top edge in device pixels without gating on sharpness.
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { DEFAULT_THEME, ensure, openWindow, restoreDpr, setDpr, sideProfile, sideReading } from '../../lib/visual.mjs';

const ratios = [1, 2, 2.5, 3];
const upperMedian = (values) => values.sort((a, b) => a - b)[2];
const rounded = (value) => Number(value.toFixed(3));

function readColumn(pic, before, rect, x) {
  // As in diag-tmidiform-top-frame, move only the midpoint that sideProfile samples.
  const sampleRect = { ...rect, x: x - rect.w / 2 };
  const luminance = sideProfile(pic, sampleRect, 'top');
  if (!luminance?.every(Number.isFinite)) return { x, measured: false };
  const rgb = luminance.map((_, i) => {
    const offset = (rect.y - 6 + i) * pic.stride + 4 * x;
    return Array.from(pic.bytes.subarray(offset, offset + 3));
  });
  const { frame, band } = sideReading(luminance);
  const outer = upperMedian(luminance.slice(0, 4));
  const inner = upperMedian(luminance.slice(8, 12));
  const frameRows = [];
  // Keep the original plateaus fixed and test each candidate with the same reader.
  for (let i = 4; i <= 9; i++) {
    if (sideReading([outer, outer, outer, outer, outer, outer, luminance[i], inner, inner, inner, inner, inner]).frame) {
      const dy = i - 6;
      frameRows.push({ y: rect.y + dy, dy, side: dy < 0 ? 'outside' : 'inside' });
    }
  }
  // Match dprEdge's before/after reading as well, without replacing the original diagnostic.
  const beforeLuminance = before?.w === pic.w && before.h === pic.h ? sideProfile(before, sampleRect, 'top') : null;
  const withBefore = beforeLuminance?.every(Number.isFinite) ? sideReading(luminance, beforeLuminance) : null;
  return { x, measured: true, luminance, rgb, outer, inner, frame, band, frameRows, beforeLuminance, withBefore };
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

async function measure(ctx, asked) {
  const { guest } = ctx;
  let dpr = null;
  let set = false;
  try {
    dpr = await setDpr(ctx, asked);
    set = Math.abs(dpr - asked) < 0.01;
    if (!set) return { asked, dpr, set, columns: [], frameRgbAcrossX: null };
    let beforeError;
    const before = await picture(guest).catch((error) => {
      beforeError = error.message;
      return null;
    });
    const { rect, base } = await openWindow(guest, 'tmidiform');
    try {
      await sleep(1500);
      const pic = await picture(guest);
      const columns = [0.25, 0.5, 0.75].map((fraction) => readColumn(pic, before, rect, Math.round(rect.x + rect.w * fraction)));
      return { asked, dpr, set, rect, columns, frameRgbAcrossX: compareRgb(columns), beforeError };
    } finally {
      await closeNew(guest, base);
    }
  } catch (error) {
    return { asked, dpr, set, columns: [], frameRgbAcrossX: null, error: error.message };
  } finally {
    await restoreDpr(ctx);
  }
}

function columnNote(column, baseline) {
  if (!column.measured) return column;
  const { luminance, outer, inner, frameRows } = column;
  return {
    ...column,
    luminance: luminance.map(rounded),
    beforeLuminance: column.beforeLuminance?.map(rounded) ?? null,
    outer: rounded(outer),
    inner: rounded(inner),
    frameRowCount: frameRows.length,
    // Signed steps between adjacent rows expose plateaus and ramps without a new threshold.
    luminanceSteps: luminance.slice(1).map((value, i) => rounded(value - luminance[i])),
    deltaFromDpr1: baseline?.measured ? {
      luminance: luminance.map((value, i) => rounded(value - baseline.luminance[i])),
      frameRowCount: frameRows.length - baseline.frameRows.length,
      frame: column.frame - baseline.frame,
      band: column.band - baseline.band,
    } : null,
  };
}

export default defineScenario({
  id: 'visual/diag-dpr-top-frame',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run(ctx) {
    await ensure(ctx, { theme: DEFAULT_THEME });
    const readings = [];
    for (const asked of ratios) readings.push(await measure(ctx, asked));
    const [baseline] = readings;
    const notes = readings.map((reading) => JSON.stringify({
      ...reading,
      columns: reading.columns.map((column, i) => columnNote(column, baseline.columns[i])),
    }));
    return { ok: readings.every(({ set, columns }) => set && columns.length === 3 && columns.every((c) => c.measured)), notes };
  },
});
