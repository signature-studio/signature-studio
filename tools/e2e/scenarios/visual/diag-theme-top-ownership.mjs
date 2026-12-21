// visual/diag-theme-top-ownership: a diagnosis, not a judgement (Issue #2791). The top side of the Settings window (F10) under the three themes that still fail,
// and the default theme as the reference, read as themeEdge reads it (the picture before the window opens is the reference of sideReading). Per x: the 12 luminances
// before and with the window, the rows that sideReading counts (index 4 to 9 that differ from both plateaus by more than 8; index 4 and 5 are left out when unchanged),
// and the RGB of those rows before and with the window. Rows at index 4 and 5 are outside the window (the desktop), index 6 to 9 are inside (the window's surface).
// The thresholds and the reading are the ones of lib/visual.mjs; ok is true when every side was measured.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { DEFAULT_THEME, THEMES, ensure, openWindow, sideProfile, sideReading } from '../../lib/visual.mjs';

const themeNames = new Map(THEMES);
const themes = ['ultra-green', 'sytrus', 'ppriime-light'].map((slug) => themeNames.get(slug));
const UNCHANGED_DELTA = 1; // lib/visual.mjs EDGE_UNCHANGED_DELTA (not exported)
const EDGE_DELTA = 8; // the plateau distance of sideReading
const median = (a) => { const s = [...a].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
const rounded = (v) => Math.round(v);
const rgbAt = (pic, x, y) => Array.from(pic.bytes.subarray(y * pic.stride + 4 * x, y * pic.stride + 4 * x + 3));
const label = (i) => (i < 6 ? `index ${i} (dy ${i - 6}, outside)` : `index ${i} (dy ${i - 6}, inside)`);

function column(pic, before, rect, x) {
  const shifted = { ...rect, x: x - rect.w / 2 };
  const p = sideProfile(pic, shifted, 'top');
  const bp = sideProfile(before, shifted, 'top');
  if (!p || !bp) return { x, measured: false };
  const reading = sideReading(p, bp);
  const hasBefore = p.slice(6).some((v, k) => Math.abs(v - bp[6 + k]) > UNCHANGED_DELTA);
  const outer = median(p.slice(0, 4)), inner = median(p.slice(8, 12));
  const rows = [];
  for (let i = 4; i <= 9; i++) {
    const unchanged = hasBefore && i < 6 && Math.abs(p[i] - bp[i]) <= UNCHANGED_DELTA;
    if (!unchanged && Math.abs(p[i] - outer) > EDGE_DELTA && Math.abs(p[i] - inner) > EDGE_DELTA) rows.push(i);
  }
  return {
    x, measured: true, reading, hasBefore,
    before: bp.map(rounded), after: p.map(rounded),
    rows: rows.map((i) => ({ i, y: rect.y - 6 + i, before: rgbAt(before, x, rect.y - 6 + i), after: rgbAt(pic, x, rect.y - 6 + i) })),
    agrees: rows.length === reading.frame,
  };
}

async function measure(ctx, theme) {
  const { guest } = ctx;
  await ensure(ctx, { theme });
  const before = await picture(guest);
  const w = await openWindow(guest, 'tmidiform');
  try {
    await sleep(1500);
    const pic = await picture(guest);
    const columns = [0.25, 0.5, 0.75].map((fraction) => column(pic, before, w.rect, Math.round(w.rect.x + w.rect.w * fraction)));
    return { theme, rect: w.rect, columns };
  } finally {
    await closeNew(guest, w.base);
  }
}

const describeRow = (r) => `${label(r.i)} before rgb [${r.before.join(', ')}] after rgb [${r.after.join(', ')}]`;

export default defineScenario({
  id: 'visual/diag-theme-top-ownership',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run(ctx) {
    const readings = [];
    for (const theme of [...themes, DEFAULT_THEME]) readings.push(await measure(ctx, theme));
    const notes = readings.map(({ theme, rect, columns }) => {
      const head = `${theme} ${JSON.stringify({ x: rounded(rect.x), y: rounded(rect.y), w: rounded(rect.w), h: rounded(rect.h) })}`;
      const lines = columns.map((c) => {
        if (!c.measured) return `x ${c.x}: not measured (no outside to read)`;
        const r = c.reading;
        const counted = c.rows.length ? c.rows.map(describeRow).join('; ') : 'none';
        return `x ${c.x}: before [${c.before.join(', ')}] with window [${c.after.join(', ')}]; unchanged-before check ${c.hasBefore ? 'on' : 'off'}; `
          + `sideReading contrast ${r.contrast}, frame ${r.frame}, band ${r.band}, sharp ${r.sharp}; rows counted: ${counted}; rows agree with frame: ${c.agrees}`;
      });
      return `${head}; ${lines.join(' | ')}`;
    });
    return { ok: readings.every((r) => r.columns.every((c) => c.measured)), notes, results: { readings } };
  },
});
